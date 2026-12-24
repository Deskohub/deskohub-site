import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { AutomationRunEventDetail } from "@deskohub/workspace-admin-api";
import type {
  AutomationRunId,
  AutomationStepId,
  AutomationWorkUnitId,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-identifiers";
import type {
  AutomationRunFailureReason,
  AutomationRunPhase,
  AutomationRunSkipReason,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import type { CampaignSendId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Match } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  emailCampaignAutomationAddressClaims,
  emailCampaignAutomationCustomerClaims,
  emailCampaignAutomationRuns,
} from "../../../../db/schema";
import { releasesAddressClaim } from "./automation-address-claims";
import { releasesCustomerClaim } from "./automation-customer-claims";
import {
  type AutomationRunEndingEntry,
  appendAutomationRunEndings,
} from "./automation-run-timeline";

/**
 * How runs end. `skipped` and `failed` carry their reason, which is also
 * the entry's detail; `condition-failed` carries the evaluation's detail.
 */
export type AutomationRunEnding =
  | {
      readonly outcome: "skipped";
      readonly reason: AutomationRunSkipReason;
    }
  | {
      readonly outcome: "failed";
      readonly reason: AutomationRunFailureReason;
    }
  | {
      readonly outcome: "condition-failed";
      readonly detail: AutomationRunEventDetail<"condition-failed">;
    }
  | {
      readonly outcome: "sent" | "unconfirmed" | "withdrawn" | "archived";
    };

/**
 * The state the caller read the runs in. A run that has moved on since
 * isn't ended.
 */
export type AutomationRunExpectation =
  | {
      readonly status: "active";
      readonly stepId?: AutomationStepId;
      readonly phase?: AutomationRunPhase;
      readonly workUnitId?: AutomationWorkUnitId | null;
    }
  | {
      readonly status: "sending";
      readonly stepId?: AutomationStepId;
      readonly workUnitId?: AutomationWorkUnitId | null;
    };

export type AutomationRunEnd = AutomationRunEnding & {
  readonly runIds: readonly AutomationRunId[];
  readonly expect: AutomationRunExpectation;
  readonly at: Temporal.Instant;
};

/**
 * The one way a run ends and its ending is corrected. No other code writes
 * `status = 'ended'` (the `automation-state-writers` Grit rule).
 */
export const AutomationRunTransitions = {
  /**
   * Ends the runs still in `expect` with one compare-and-set, records one
   * timeline entry per run it ended, and returns those runs. Runs CAS in
   * the lock order of §5.4: after the lifecycle lock and any triggering
   * reservations, before claims, sends, recipients, batches and units. A
   * run ending `skipped` or `failed` releases its once-per-customer claim,
   * and its address claim unless consent was withdrawn.
   */
  end: Effect.fn("AutomationRunTransitions.end")(function* (
    input: AutomationRunEnd
  ) {
    const { db } = yield* WorkspaceTransaction;
    const recorded = endingRecord(input);
    const ended = yield* db
      .update(emailCampaignAutomationRuns)
      .set({
        status: "ended",
        phase: null,
        dueAt: null,
        outcome: input.outcome,
        outcomeReason: recorded.reason,
        endedAt: input.at,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          inArray(
            emailCampaignAutomationRuns.id,
            lockedInIdOrder(db, input.runIds, input.expect)
          ),
          expectationCondition(input.expect)
        )
      )
      .returning({
        runId: emailCampaignAutomationRuns.id,
        stepId: emailCampaignAutomationRuns.stepId,
      });
    yield* appendAutomationRunEndings(
      ended.map((run) => recorded.entry({ ...run, at: input.at }))
    );
    const endedIds = ended.map((run): AutomationRunId => run.runId);
    // A run that never reached the provider, or that it definitively
    // refused, gives up its once-per-customer claim; any other ending may
    // have mailed the customer, so the claim stays.
    if (releasesCustomerClaim(input.outcome) && endedIds.length > 0) {
      yield* db
        .delete(emailCampaignAutomationCustomerClaims)
        .where(inArray(emailCampaignAutomationCustomerClaims.runId, endedIds));
    }
    if (releasesAddressClaim(input) && endedIds.length > 0) {
      yield* db
        .delete(emailCampaignAutomationAddressClaims)
        .where(inArray(emailCampaignAutomationAddressClaims.runId, endedIds));
    }
    return endedIds;
  }),
  /**
   * Corrects ended `unconfirmed` runs to `sent` once a provider report
   * proves their emails went out, and records a `sent` timeline entry per
   * corrected run. Their end and once-per-customer claims stay as they are.
   * The caller holds the runs' recipient rows, as settlement does before it
   * ends runs, so a report and a settlement can't miss each other.
   */
  confirmSent: Effect.fn("AutomationRunTransitions.confirmSent")(
    function* (input: {
      readonly recipients: readonly {
        readonly sendId: CampaignSendId;
        readonly dotyposCustomerId: DotyposCustomerId;
      }[];
      readonly at: Temporal.Instant;
    }) {
      const { db } = yield* WorkspaceTransaction;
      const confirmed = yield* db
        .update(emailCampaignAutomationRuns)
        .set({ outcome: "sent", updatedAt: sql`now()` })
        .where(
          and(
            eq(emailCampaignAutomationRuns.status, "ended"),
            eq(emailCampaignAutomationRuns.outcome, "unconfirmed"),
            or(
              ...input.recipients.map((recipient) =>
                and(
                  eq(emailCampaignAutomationRuns.sendId, recipient.sendId),
                  eq(
                    emailCampaignAutomationRuns.dotyposCustomerId,
                    recipient.dotyposCustomerId
                  )
                )
              )
            )
          )
        )
        .returning({
          runId: emailCampaignAutomationRuns.id,
          stepId: emailCampaignAutomationRuns.stepId,
        });
      yield* appendAutomationRunEndings(
        confirmed.map((run) => ({ ...run, kind: "sent", at: input.at }))
      );
    }
  ),
};

type EndedRun = {
  readonly runId: AutomationRunId;
  readonly stepId: AutomationStepId;
  readonly at: Temporal.Instant;
};

/** The reason column and the timeline entry an ending records. */
const endingRecord = (
  ending: AutomationRunEnding
): {
  readonly reason: AutomationRunSkipReason | AutomationRunFailureReason | null;
  readonly entry: (run: EndedRun) => AutomationRunEndingEntry;
} =>
  Match.value(ending).pipe(
    Match.discriminatorsExhaustive("outcome")({
      skipped: ({ reason }) => ({
        reason,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "skipped",
          detail: { reason },
        }),
      }),
      failed: ({ reason }) => ({
        reason,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "failed",
          detail: { reason },
        }),
      }),
      "condition-failed": ({ detail }) => ({
        reason: null,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "condition-failed",
          detail,
        }),
      }),
      sent: () => ({
        reason: null,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "sent",
        }),
      }),
      unconfirmed: () => ({
        reason: null,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "unconfirmed",
        }),
      }),
      withdrawn: () => ({
        reason: null,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "withdrawn",
        }),
      }),
      archived: () => ({
        reason: null,
        entry: (run: EndedRun): AutomationRunEndingEntry => ({
          ...run,
          kind: "archived",
        }),
      }),
    })
  );

/**
 * The runs still in `expect`, row-locked in id order (§5.4) within the
 * ending statement, so two transactions ending overlapping runs can't
 * deadlock. The outer statement rechecks `expect` after any lock wait.
 */
const lockedInIdOrder = (
  db: Pick<WorkspaceDatabaseClient, "select">,
  runIds: readonly AutomationRunId[],
  expect: AutomationRunExpectation
) =>
  db
    .select({ id: emailCampaignAutomationRuns.id })
    .from(emailCampaignAutomationRuns)
    .where(
      and(
        inArray(emailCampaignAutomationRuns.id, [...runIds]),
        expectationCondition(expect)
      )
    )
    .orderBy(emailCampaignAutomationRuns.id)
    .for("update");

const expectationCondition = (expect: AutomationRunExpectation) =>
  and(
    eq(emailCampaignAutomationRuns.status, expect.status),
    expect.stepId === undefined
      ? undefined
      : eq(emailCampaignAutomationRuns.stepId, expect.stepId),
    "phase" in expect && expect.phase !== undefined
      ? eq(emailCampaignAutomationRuns.phase, expect.phase)
      : undefined,
    expect.workUnitId === undefined
      ? undefined
      : workUnitCondition(expect.workUnitId)
  );

const workUnitCondition = (workUnitId: AutomationWorkUnitId | null) =>
  workUnitId === null
    ? isNull(emailCampaignAutomationRuns.workUnitId)
    : eq(emailCampaignAutomationRuns.workUnitId, workUnitId);
