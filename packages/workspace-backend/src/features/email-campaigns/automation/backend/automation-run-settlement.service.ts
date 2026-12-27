import type { AutomationRunId } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type { CampaignSendId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type {
  CampaignRecipientSkipReason,
  CampaignRecipientStatus,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-states";
import { and, asc, eq } from "drizzle-orm";
import { Array as Arr, Context, Effect, Layer, Match, Option } from "effect";
import { WorkspaceTransaction } from "../../../../db/database.service";
import {
  emailCampaignAutomationRuns,
  emailCampaignRecipients,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import { discountUnavailableFailureCode } from "../../backend/campaign-batch-delivery.service";
import { personalizationUnsupportedFailureCode } from "./automated-campaign-send";
import {
  type AutomationRunEnding,
  AutomationRunTransitions,
} from "./automation-run-transitions";
import {
  type AutomationRunTrigger,
  automationRunTriggerColumns,
  withAutomationRunTrigger,
} from "./automation-run-trigger";
import { passReminderWithdrawnCode } from "./pass-reminder-delivery";

export interface IAutomationRunSettlement {
  /**
   * Ends the `sending` runs an automated send carried, from their
   * recipients' settled statuses, in the transaction that settles the send:
   * an accepted email ends `sent`, `unconfirmed` stays `unconfirmed`,
   * `skipped` ends with the recipient's skip reason and `failed` ends
   * `failed / delivery-refused`. A run whose recipient is still `pending`
   * stays `sending` and is logged.
   */
  readonly settle: (send: {
    readonly sendId: CampaignSendId;
    readonly at: Temporal.Instant;
  }) => Effect.Effect<void, DatabaseQueryError, WorkspaceTransaction>;
}

/** Settles the automation runs behind a delivered automated send. */
export class AutomationRunSettlement extends Context.Service<
  AutomationRunSettlement,
  IAutomationRunSettlement
>()("@deskohub-workspace/email-campaigns/AutomationRunSettlement") {
  static Default = Layer.succeed(this, {
    settle: Effect.fn("AutomationRunSettlement.settle")(function* (send: {
      readonly sendId: CampaignSendId;
      readonly at: Temporal.Instant;
    }) {
      yield* sendingRuns(send.sendId).pipe(
        Effect.map(settlementOf),
        Effect.tap(({ endings }) =>
          Effect.forEach(endings, ({ ending, runIds }) =>
            AutomationRunTransitions.end({
              ...ending,
              runIds,
              expect: { status: "sending" },
              at: send.at,
            })
          )
        ),
        Effect.tap(({ unsettled }) =>
          Effect.logWarning(
            "Automated send settled with runs left sending"
          ).pipe(
            Effect.annotateLogs({ sendId: send.sendId, runs: unsettled }),
            Effect.when(Effect.succeed(unsettled > 0))
          )
        )
      );
    }),
  });
}

type SendingRun = {
  readonly runId: AutomationRunId;
  readonly recipientStatus: CampaignRecipientStatus;
  readonly skipReason: CampaignRecipientSkipReason | null;
  readonly failureCode: string | null;
  readonly trigger: AutomationRunTrigger;
};

/**
 * The send's `sending` runs with their recipients, in id order. It locks the
 * recipient rows, so a delivery report either lands before this read or
 * waits and corrects the run it ended (`AutomationRunTransitions.confirmSent`).
 */
const sendingRuns = (sendId: CampaignSendId) =>
  Effect.flatMap(WorkspaceTransaction, ({ db }) =>
    db
      .select({
        runId: emailCampaignAutomationRuns.id,
        recipientStatus: emailCampaignRecipients.status,
        skipReason: emailCampaignRecipients.skipReason,
        failureCode: emailCampaignRecipients.failureCode,
        ...automationRunTriggerColumns,
      })
      .from(emailCampaignAutomationRuns)
      .innerJoin(
        emailCampaignRecipients,
        and(
          eq(
            emailCampaignRecipients.sendId,
            emailCampaignAutomationRuns.sendId
          ),
          eq(
            emailCampaignRecipients.dotyposCustomerId,
            emailCampaignAutomationRuns.dotyposCustomerId
          )
        )
      )
      .where(
        and(
          eq(emailCampaignAutomationRuns.sendId, sendId),
          eq(emailCampaignAutomationRuns.status, "sending")
        )
      )
      .orderBy(asc(emailCampaignAutomationRuns.id))
      .for("update", { of: emailCampaignRecipients })
      .pipe(Effect.map((rows) => rows.map(withAutomationRunTrigger)))
  );

/**
 * Groups the runs by the ending their recipient settles them with, keeping
 * id order within each group, and counts the runs left unsettled.
 */
const settlementOf = (runs: readonly SendingRun[]) => {
  const ended = runs.flatMap((run) =>
    Option.match(recipientEnding(run), {
      onNone: () => [],
      onSome: (ending) => [{ ending, runId: run.runId }],
    })
  );
  const endings = Object.values(
    Arr.groupBy(ended, ({ ending }) =>
      "reason" in ending ? `${ending.outcome}:${ending.reason}` : ending.outcome
    )
  ).map((group) => ({
    ending: group[0].ending,
    runIds: group.map(({ runId }) => runId),
  }));
  return { endings, unsettled: runs.length - ended.length };
};

/**
 * How a recipient's settled status ends its run; none while `pending`, or
 * for a `skipped` recipient without a reason, which the recipient CHECK
 * rules out.
 */
const recipientEnding = (run: SendingRun): Option.Option<AutomationRunEnding> =>
  Match.value(run.recipientStatus).pipe(
    Match.when(Match.is("sent", "delivered", "complained", "bounced"), () =>
      Option.some<AutomationRunEnding>({ outcome: "sent" })
    ),
    Match.when("unconfirmed", () =>
      Option.some<AutomationRunEnding>({ outcome: "unconfirmed" })
    ),
    Match.when("skipped", () =>
      Option.fromNullishOr(run.skipReason).pipe(
        Option.filter((reason) => reason !== "missing-email-language"),
        Option.map(
          (reason): AutomationRunEnding => ({ outcome: "skipped", reason })
        )
      )
    ),
    Match.when("failed", () =>
      Option.some<AutomationRunEnding>(failedRecipientEnding(run))
    ),
    Match.when("pending", () => Option.none()),
    Match.exhaustive
  );

/**
 * A failed recipient's run ending: a pass reminder withdrawn before its
 * request ends `withdrawn`; a discount the email couldn't issue a code from
 * ends `failed / discount-unavailable`, and a frozen email that can't be
 * delivered personalized `failed / evaluation-unavailable` (both fail
 * closed); any other failure is a refused delivery.
 */
const failedRecipientEnding = (run: SendingRun): AutomationRunEnding => {
  if (
    run.trigger._tag === "PassReminder" &&
    run.failureCode === passReminderWithdrawnCode
  )
    return { outcome: "withdrawn" };
  if (run.failureCode === discountUnavailableFailureCode)
    return { outcome: "failed", reason: "discount-unavailable" };
  if (run.failureCode === personalizationUnsupportedFailureCode)
    return { outcome: "failed", reason: "evaluation-unavailable" };
  return { outcome: "failed", reason: "delivery-refused" };
};
