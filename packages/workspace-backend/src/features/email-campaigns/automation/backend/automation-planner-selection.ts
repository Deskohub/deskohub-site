import type { AutomationWorkUnitKind } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-work-units";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import {
  emailCampaignAutomations as automations,
  emailCampaigns as campaigns,
  customerEvents,
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRuns as runs,
  emailCampaignAutomationWorkUnits as units,
  emailCampaignAutomationVersions as versions,
  workspaceReservations,
} from "../../../../db/schema";
import { automationRunStepKind } from "./automation-version-flows";

/** Selection before the planner's time bounds, locks and batch limits. */
export const scheduleCanEnter = (db: WorkspaceDatabaseClient) =>
  and(
    eq(campaigns.status, "active"),
    isNotNull(automations.nextFireAt),
    notExists(
      db
        .select({ campaignId: fires.campaignId })
        .from(fires)
        .where(
          and(
            eq(fires.campaignId, automations.campaignId),
            eq(fires.status, "entering")
          )
        )
    )
  );

const unownedRun = and(eq(runs.status, "active"), isNull(runs.workUnitId));
export const timerRun = and(
  unownedRun,
  eq(campaigns.status, "active"),
  or(
    eq(runs.phase, "waiting"),
    sql`${automationRunStepKind} is distinct from 'Condition' and ${automationRunStepKind} is distinct from 'Send'`
  )
);
export const conditionRun = and(
  unownedRun,
  eq(campaigns.status, "active"),
  eq(runs.phase, "ready"),
  sql`${automationRunStepKind} = 'Condition'`
);

export const atSendStep = (extra?: SQL) => sql`exists (
    select 1 from jsonb_array_elements(${versions.flow} -> 'steps') as step
    where step ->> '_tag' = 'Send' and step ->> 'id' = ${runs.stepId}${extra ? sql` and ${extra}` : sql``}
  )`;
export const sendRun = and(unownedRun, eq(runs.phase, "ready"), atSendStep());

export const acceptingEvents = and(
  eq(campaigns.status, "active"),
  isNotNull(automations.acceptingSince)
);
export const unownedEvent = and(
  isNull(customerEvents.automationProcessedAt),
  isNull(customerEvents.automationUnitId)
);
export const unprocessedCancellation = and(
  eq(customerEvents.kind, "reservation-cancelled"),
  isNull(customerEvents.automationProcessedAt)
);
export const cancellationRun = and(
  eq(runs.status, "active"),
  eq(runs.triggerKind, "reservation-cancelled"),
  isNotNull(runs.triggerReservationId)
);

export const supportedUnit = (kinds: readonly AutomationWorkUnitKind[]) =>
  inArray(units.kind, kinds);
export const plannedUnit = (kinds: readonly AutomationWorkUnitKind[]) =>
  and(supportedUnit(kinds), eq(units.status, "planned"));
export const claimedUnit = eq(units.status, "claimed");
export const enqueuedUnit = eq(units.status, "enqueued");
/** Persisted sends must recover even after cancellation. */
export const recoverable = or(
  isNull(units.cancelRequestedAt),
  isNotNull(units.sendId)
);
export const markedForDrop = and(
  isNotNull(units.cancelRequestedAt),
  isNull(units.sendId)
);
export const unclaimedResendAfter = { minutes: 10 } as const;
/**
 * D28: the runs a `reservation-cancelled` event withdraws, its
 * reservation's `active` runs except those a cancellation triggered.
 */
export const withdrawableRuns = and(
  eq(runs.triggerReservationId, customerEvents.workspaceReservationId),
  eq(runs.status, "active"),
  ne(runs.triggerKind, "reservation-cancelled")
);

/**
 * The event's reservation, while the event's cancellation stands: still
 * cancelled at the event's instant, so no restore has undone it.
 */
export const standingCancellation = and(
  eq(workspaceReservations.id, customerEvents.workspaceReservationId),
  eq(workspaceReservations.reservationCancelledAt, customerEvents.occurredAt)
);

/**
 * The triggering reservation of a run a cancellation triggered, once a
 * restore has undone that cancellation: the reservation is no longer
 * cancelled at the run's trigger instant.
 */
export const undoneCancellation = and(
  eq(workspaceReservations.id, runs.triggerReservationId),
  or(
    isNull(workspaceReservations.reservationCancelledAt),
    ne(workspaceReservations.reservationCancelledAt, runs.triggerAt)
  )
);
