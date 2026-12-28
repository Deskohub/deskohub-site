import { emailAutomationTickMinutes } from "@deskohub/workspace-admin-api";
import type { AutomationWorkUnitKind } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-work-units";
import { getPassReminderDueAt } from "@deskohub/workspace-domain/features/passes/pass-reminder-schedule";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, exists, or, type SQLWrapper, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import {
  combineNeeds,
  noRecoveryNeeded,
  recoveryNeed,
} from "../../../../db/recovery-need";
import {
  emailCampaignAutomations as automations,
  emailCampaigns as campaigns,
  customerEventSweeps,
  customerEvents,
  emailCampaignAutomationEngine as engine,
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRunEvents as progress,
  emailCampaignAutomationRuns as runs,
  emailCampaignAutomationWorkUnits as units,
  emailCampaignAutomationVersions as versions,
  workspaceReservations,
} from "../../../../db/schema";
import { missingCustomerEvents } from "../../../../shared/backend/customer-events/customer-event-reconciler";
import type { ReservationVisits } from "../../../reservation/backend/reservation-visits.service";
import { enteringRunFire, entryWait } from "./automation-fire-addresses";
import {
  acceptingEvents,
  atSendStep,
  cancellationRun,
  claimedUnit,
  conditionRun,
  enqueuedUnit,
  markedForDrop,
  plannedUnit,
  recoverable,
  scheduleCanEnter,
  sendRun,
  standingCancellation,
  supportedUnit,
  timerRun,
  unclaimedResendAfter,
  undoneCancellation,
  unownedEvent,
  unprocessedCancellation,
  withdrawableRuns,
} from "./automation-planner-selection";
import { replanAt } from "./automation-unit-planning";
import { nextVisitNeed, visitDemand } from "./automation-visit-demand";
import { firstReminderPages } from "./pass-reminder-planning";
import { PassReminderWritesOpen } from "./pass-reminder-write-policy";
import { plannedSweepPage } from "./sweep-page";

type PageDeadline = { readonly key: string; readonly due: Temporal.Instant };

/** Keep the actual due time for health, even when a retry waits for the net. */
export const plannerDemand = Effect.fn("AutomationPlanner.demand")(function* (
  db: WorkspaceDatabaseClient,
  at: Temporal.Instant,
  kinds: readonly AutomationWorkUnitKind[],
  source: "health" | "wake"
) {
  const visits = yield* visitDemand(db);
  const cursors = yield* db.select().from(customerEventSweeps);
  const pages = cursors.flatMap(
    ({ source, windowStartsAt, windowEndsAt, nextPage, updatedAt }) =>
      windowStartsAt && windowEndsAt && nextPage
        ? [
            {
              key: plannedSweepPage({
                source,
                window: { startsAt: windowStartsAt, endsAt: windowEndsAt },
                page: nextPage,
              }).key,
              due: updatedAt,
            },
          ]
        : []
  );
  // A six-hour gap crossing 10:00 Prague always ends on that same date.
  // Include tomorrow even after today's key is taken. Local health can
  // observe actual units, but cannot know whether the release gate is open.
  const today = getWorkspaceDate(at);
  const reminders = yield* Effect.forEach(
    source === "wake" ? [today, today.add({ days: 1 })] : [],
    (date) => {
      const dueDate = plainDateStringSchema.make(date.toString());
      return firstReminderPages(db, dueDate).pipe(
        Effect.map((pages) =>
          pages.map(({ key }) => ({ key, due: getPassReminderDueAt(dueDate) }))
        )
      );
    }
  );
  if (reminders.some((group) => group.length > 0)) {
    const open = yield* PassReminderWritesOpen;
    if (yield* open) pages.push(...reminders.flat());
  }
  const clock = cursors.find(
    (cursor) => cursor.source === "reservation-activity"
  );
  const [work] = yield* outstandingWork(db, at, kinds, pages);
  return {
    visits,
    clock,
    cursors,
    lookupFailedAt: work?.lookupFailedAt ?? null,
    lastPlannedAt: work?.lastPlannedAt ?? null,
    oldest: work?.oldest ?? null,
    need: work
      ? { due: work.due, outstanding: work.outstanding, agedOut: work.agedOut }
      : noRecoveryNeeded,
  };
});

export const nextPlannerNeed = Effect.fn("AutomationPlanner.nextPlannerNeed")(
  function* (
    db: WorkspaceDatabaseClient,
    at: Temporal.Instant,
    kinds: readonly AutomationWorkUnitKind[],
    visits: ReservationVisits["Service"]
  ) {
    const local = yield* plannerDemand(db, at, kinds, "wake");
    // Only the open page can advance the clock. Its existing unit, claim
    // or backoff owns the next deadline, even when a later visit is due.
    if (!local.clock || local.clock.nextPage !== null) return local.need;
    const visit = yield* nextVisitNeed(
      db,
      visits,
      local.visits,
      local.clock.sweptUntil,
      at,
      local
    );
    return combineNeeds([local.need, visit]);
  }
);

const instant = (value: Temporal.Instant) =>
  sql`${sql.param(value, units.createdAt)}::timestamptz`;

/** The planner can revisit only these exact page keys. Open units are
 * covered separately by promotion, claim expiry and enqueue recovery. */
const pageWork = (pages: readonly PageDeadline[]) => {
  if (!pages.length) return [];
  const values = pages.map(
    ({ key, due }) => sql`(${key}::text,${instant(due)})`
  );
  return [
    sql`select coalesce(${replanAt},page.due), coalesce(${units.createdAt},page.due)
   from (values ${sql.join(values, sql`, `)}) page(key,due)
   left join ${units} on ${units.key}=page.key
   where ${units.id} is null or ${units.status}='failed'`,
  ];
};

// The exact SQL inverse of floor-to-tick intake and timer selection. Postgres
// instants have microsecond precision, including a tick's first microsecond.
const tick = (column: SQLWrapper) =>
  sql`date_bin(${emailAutomationTickMinutes} * interval '1 minute', ${column} - interval '1 microsecond', timestamptz 'epoch') + ${emailAutomationTickMinutes} * interval '1 minute'`;
const deadline = (due: SQLWrapper, since: SQLWrapper = due) => ({
  due: sql`${due}`.as("due"),
  since: sql`${since}`.as("since"),
});

// A Wait's due time and a Send's first eligibility can be days after
// entry. A deferred Send, however, rewrites dueAt each time it polls.
// Only a hold beyond the next polling tick (e.g. a one-off email gap)
// establishes a new eligibility time. The timeline survives a wake back
// to ready and replacement deliveries. The (run_id, sequence) key
// confines this lookup to the run whose deadline we are computing.
const recheck = sql`(${progress.detail}->>'recheckAt')::timestamptz`;
const holdUntil = sql`(select max(case
    when ${recheck} > ${tick(sql`${progress.at} + interval '1 microsecond'`)}
    then ${tick(recheck)} else ${runs.stepEnteredAt} end)
  from ${progress}
  where ${progress.runId} = ${runs.id}
    and ${progress.stepId} = ${runs.stepId} and ${progress.kind} = 'deferred')`;
const stepEligible = sql`greatest(${runs.stepEnteredAt}, ${holdUntil},
  ${fires.createdAt} + ${entryWait.hours} * interval '1 hour')`;
const runDue = sql`case when ${timerRun} then ${tick(runs.dueAt)}
  when ${fires.createdAt} is not null and ${sendRun}
    then greatest(${runs.stepEnteredAt}, ${fires.createdAt} + ${entryWait.hours} * interval '1 hour')
  else ${runs.stepEnteredAt} end`;
const eventDue = sql`greatest(${tick(customerEvents.occurredAt)},${customerEvents.recordedAt})`;

// Intake, condition and deliver keys include the planning instant. A
// replacement still owns the original subjects. Let the newest eligible
// subject keep a mixed batch alive, without resetting older batches on
// every repack. Other units retain their creation time through replans.
const subjectIds = (field: "runIds" | "eventIds") =>
  sql`select jsonb_array_elements_text(case when jsonb_typeof(${units.subject}->${field}::text) = 'array'
    then ${units.subject}->${field}::text else '[]'::jsonb end)`;
const unitOrigin = sql`coalesce(case
  when ${units.kind} in ('condition', 'deliver') then (
    select max(case when ${units.kind} = 'deliver' then ${stepEligible} else ${runs.stepEnteredAt} end)
    from ${runs} left join ${fires} on ${enteringRunFire}
    where ${runs.id} in (${subjectIds("runIds")}) and ${runs.workUnitId} = ${units.id})
  when ${units.kind} = 'intake' then (
    select max(${eventDue}) from ${customerEvents}
    where ${customerEvents.id} in (${subjectIds("eventIds")}) and ${customerEvents.automationUnitId} = ${units.id})
  end, ${units.createdAt})`;

const unitWork = (
  db: WorkspaceDatabaseClient,
  kinds: readonly AutomationWorkUnitKind[]
) => {
  const deadlines = db
    .select(
      deadline(
        sql`case when ${claimedUnit} then ${units.claimExpiresAt}
            when ${enqueuedUnit} and (${markedForDrop}) then ${units.cancelRequestedAt}
            when ${enqueuedUnit} then coalesce(${units.enqueuedAt}, ${units.createdAt})
              + ${unclaimedResendAfter.minutes} * interval '1 minute' + interval '1 microsecond'
            else ${units.createdAt} end`,
        unitOrigin
      )
    )
    .from(units)
    .where(
      or(
        plannedUnit(kinds),
        and(
          supportedUnit(kinds),
          or(claimedUnit, enqueuedUnit),
          or(recoverable, markedForDrop)
        )
      )
    );
  // A claim expires on its boundary, while a lost enqueue can only be
  // resent strictly after it. Use the last instant in each occupied
  // millisecond so both are actionable in the same Cloud Tasks bucket.
  return sql`select max(due) over (partition by date_trunc('milliseconds',due)), since
    from (${deadlines}) unit_deadlines`;
};

/** One snapshot, no locks, no selection caps. Retry each overdue row before
 * taking the minimum so a stuck row never hides an earlier future deadline. */
const outstandingWork = (
  db: WorkspaceDatabaseClient,
  at: Temporal.Instant,
  kinds: readonly AutomationWorkUnitKind[],
  pages: readonly PageDeadline[]
) => {
  const work = [
    db
      .select(deadline(automations.nextFireAt))
      .from(automations)
      .innerJoin(campaigns, eq(campaigns.id, automations.campaignId))
      .where(scheduleCanEnter(db)),
    db
      .select(
        deadline(
          runDue,
          sql`case when ${atSendStep()} then ${stepEligible} else ${runDue} end`
        )
      )
      .from(runs)
      .innerJoin(campaigns, eq(campaigns.id, runs.campaignId))
      .innerJoin(versions, eq(versions.id, runs.versionId))
      .leftJoin(fires, enteringRunFire)
      .where(
        and(eq(campaigns.status, "active"), or(timerRun, conditionRun, sendRun))
      ),
    db
      .select(deadline(customerEvents.recordedAt))
      .from(runs)
      .innerJoin(customerEvents, withdrawableRuns)
      .innerJoin(workspaceReservations, standingCancellation)
      .where(unprocessedCancellation),
    db
      .select(deadline(workspaceReservations.updatedAt))
      .from(runs)
      .innerJoin(workspaceReservations, undoneCancellation)
      .where(cancellationRun),
    unitWork(db, kinds),
    ...eventWork(db, at),
    ...pageWork(pages),
  ];
  return db
    .select({
      lastPlannedAt:
        sql`(select ${engine.lastPlannedAt} from ${engine} where ${engine.id}=1)`.mapWith(
          engine.lastPlannedAt
        ),
      lookupFailedAt:
        sql`(select ${engine.visitLookupFailedAt} from ${engine} where ${engine.id}=1)`.mapWith(
          engine.visitLookupFailedAt
        ),
      oldest: sql`min(due)`.mapWith(units.createdAt),
      ...recoveryNeed(at, sql`due`, sql`since`),
    })
    .from(sql`(${sql.join(work, sql` union all `)}) deadlines`);
};

const eventWork = (db: WorkspaceDatabaseClient, at: Temporal.Instant) => {
  const accepting = acceptsCustomerEvents(db);
  const missing = missingCustomerEvents(db, at);
  return [
    db
      .select(deadline(eventDue))
      .from(customerEvents)
      .where(and(accepting, unownedEvent)),
    ...Object.values(missing).map((selection) => {
      const source = selection.as("missing");
      return db
        .select(deadline(source.occurredAt))
        .from(source)
        .where(accepting);
    }),
  ];
};

export const acceptsCustomerEvents = (db: WorkspaceDatabaseClient) =>
  exists(
    db
      .select({ id: automations.campaignId })
      .from(automations)
      .innerJoin(campaigns, eq(campaigns.id, automations.campaignId))
      .where(acceptingEvents)
  );
