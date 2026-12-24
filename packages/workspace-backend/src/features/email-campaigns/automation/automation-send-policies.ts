import type { AutomationOneOffCampaignGapType as AutomationOneOffCampaignGap } from "@deskohub/workspace-admin-api";
import type {
  AutomationRunSkipReason,
  AutomationSendDeferralCause,
} from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-states";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { addCalendarDuration } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Data, Option } from "effect";
import type { OneOffCampaignEmails } from "../backend/campaign-candidate.repository";

/**
 * When a Send's one-off campaign gap after the customer's latest one-off
 * campaign email ends: that many Prague calendar days later. The send may
 * go out at this instant.
 */
export const oneOffCampaignGapEndsAt = (
  latestOneOffEmailAt: Temporal.Instant,
  gap: AutomationOneOffCampaignGap
) =>
  addCalendarDuration({
    instant: latestOneOffEmailAt,
    duration: { days: gap.days },
    timeZone: workspaceSiteConstants.location.timeZone,
  });

/**
 * When a send the one-off campaign gap holds at `at` is checked again: the
 * gap's end after the latest one-off email the customer received, while
 * it's still ahead, or `inFlightRecheckAt` while a one-off email is in
 * flight to them, whichever is later. None when the gap doesn't hold it;
 * a gap ending exactly at `at` has ended.
 */
export const oneOffCampaignGapHold = (input: {
  readonly emails: OneOffCampaignEmails | undefined;
  readonly gap: AutomationOneOffCampaignGap;
  readonly at: Temporal.Instant;
  readonly inFlightRecheckAt: Temporal.Instant;
}): Option.Option<Temporal.Instant> => {
  const { emails } = input;
  if (emails === undefined) return Option.none();
  const holds = [
    ...(emails.latestReceivedAt === null
      ? []
      : [oneOffCampaignGapEndsAt(emails.latestReceivedAt, input.gap)]
    ).filter((end) => Temporal.Instant.compare(end, input.at) > 0),
    ...(emails.inFlight ? [input.inFlightRecheckAt] : []),
  ];
  return holds.length === 0
    ? Option.none()
    : Option.some(holds.reduce(laterInstant));
};

const laterInstant = (a: Temporal.Instant, b: Temporal.Instant) =>
  Temporal.Instant.compare(a, b) >= 0 ? a : b;

/** What the deliver unit's commit does with one run (§5.9 step 2). */
export type DeliverVerdict = Data.TaggedEnum<{
  Send: Record<never, never>;
  Withdraw: Record<never, never>;
  Skip: {
    readonly reason: Extract<
      AutomationRunSkipReason,
      "already-sent-once" | "consent-withdrawn"
    >;
  };
  Defer: {
    readonly recheckAt: Temporal.Instant;
    readonly cause: AutomationSendDeferralCause;
  };
}>;
export const DeliverVerdict = Data.taggedEnum<DeliverVerdict>();

/**
 * The order a Send step's policies are judged in, for the deliver unit's
 * commit and the dry run alike: a customer the campaign already sent its
 * email skips the run; otherwise the one-off campaign gap defers it.
 */
export const sendPolicyVerdictOf = (input: {
  readonly alreadySentOnce: boolean;
  readonly gapHold: Option.Option<Temporal.Instant>;
}): Exclude<DeliverVerdict, { readonly _tag: "Withdraw" }> =>
  input.alreadySentOnce
    ? DeliverVerdict.Skip({ reason: "already-sent-once" })
    : Option.match(input.gapHold, {
        onNone: () => DeliverVerdict.Send(),
        onSome: (recheckAt) =>
          DeliverVerdict.Defer({ recheckAt, cause: "one-off-campaign-gap" }),
      });

/**
 * One run's verdict from its trigger and its Send step's policies: a
 * withdrawn trigger withdraws it; otherwise a policy skip stands; otherwise
 * a moved trigger or the gap defers it to the later of their rechecks.
 */
export const deliverVerdictOf = (input: {
  readonly trigger: "send" | "withdraw" | "defer";
  readonly alreadySentOnce: boolean;
  readonly gapHold: Option.Option<Temporal.Instant>;
  readonly triggerRecheckAt: Temporal.Instant;
}): DeliverVerdict => {
  if (input.trigger === "withdraw") return DeliverVerdict.Withdraw();
  const verdict = sendPolicyVerdictOf(input);
  if (input.trigger === "send" || verdict._tag === "Skip") return verdict;
  // The later recheck wins; the gap names a tie.
  return verdict._tag === "Defer" &&
    Temporal.Instant.compare(verdict.recheckAt, input.triggerRecheckAt) >= 0
    ? verdict
    : DeliverVerdict.Defer({
        recheckAt: input.triggerRecheckAt,
        cause: "trigger-not-reached",
      });
};
