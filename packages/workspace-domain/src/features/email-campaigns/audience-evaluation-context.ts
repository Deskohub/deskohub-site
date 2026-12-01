import { Option } from "effect";
import type { WorkspaceReservationId } from "../reservation/persistence-contracts";
import type { AutomationTriggerKind } from "./automation/automation-states";
import type { CampaignId } from "./campaign-identifiers";

/**
 * The event an automation evaluates a condition for: a schedule's fire or
 * the customer event that started the run. Trigger-relative periods count
 * from `at`.
 */
type AudienceTrigger = {
  readonly kind: AutomationTriggerKind;
  readonly at: Temporal.Instant;
  /** The triggering reservation of a reservation event. */
  readonly reservationId: Option.Option<WorkspaceReservationId>;
};

/**
 * What an audience is evaluated against. One-off sends and previews use the
 * evaluation time only; an automation adds its own campaign, which `This`
 * campaign sources name, and its trigger.
 */
export type AudienceEvaluationContext = {
  readonly now: Temporal.Instant;
  readonly campaignId: Option.Option<CampaignId>;
  readonly trigger: Option.Option<AudienceTrigger>;
  /**
   * `now` is a past moment a dry run replays, so Workspace has since
   * recorded what came after it. Live evaluations run at the present and
   * leave it unset.
   */
  readonly replayed?: boolean;
};

/** The context of a one-off evaluation at `now`: no campaign, no trigger. */
export const audienceEvaluationAt = (
  now: Temporal.Instant
): AudienceEvaluationContext => ({
  now,
  campaignId: Option.none(),
  trigger: Option.none(),
});
