import { emailAutomationTickMinutes } from "@deskohub/workspace-admin-api";
import type { AutomationWorkUnitKind } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-work-units";
import { getPassReminderDueAt } from "@deskohub/workspace-domain/features/passes/pass-reminder-schedule";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  lte,
  notExists,
  or,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Option } from "effect";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import {
  emailCampaignAutomations as automations,
  emailCampaigns as campaigns,
  customerEventSweeps,
  customerEvents,
  emailCampaignAutomationScheduleFires as fires,
  emailCampaignAutomationRuns as runs,
  emailCampaignAutomationWorkUnits as units,
  emailCampaignAutomationVersions as versions,
  workspaceReservations,
} from "../../../../db/schema";
import { missingCustomerEvents } from "../../../../shared/backend/customer-events/customer-event-reconciler";
import { nextActivityCheck } from "../../../reservation/backend/reservation-activity-sweep-window";
import { countedReservationCondition } from "../../../reservation/backend/reservation-visits.service";
import { enteringRunFire, entryWait } from "./automation-fire-addresses";
import {
  acceptingEvents,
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
import { firstReminderPages } from "./pass-reminder-planning";
import { plannedSweepPage } from "./sweep-page";

type PageDeadline = { readonly key: string; readonly due: Temporal.Instant };

const retry = { minutes: 15 } as const;
const stale = { hours: 24 } as const;

/** Keep the actual due time for health, even when a retry waits for the net. */
export const plannerDemand = Effect.fn("AutomationPlanner.demand")(function* (
  db: WorkspaceDatabaseClient,
  at: Temporal.Instant,
  kinds: readonly AutomationWorkUnitKind[]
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
  // Include tomorrow even after today's key is taken. A live gate check
  // belongs to planning and delivery, never to this local health read.
  const today = getWorkspaceDate(at);
  const reminders = yield* Effect.forEach(
    [today, today.add({ days: 1 })],
    (date) => {
      const dueDate = plainDateStringSchema.make(date.toString());
      return firstReminderPages(db, dueDate).pipe(
        Effect.map((pages) =>
          pages.map(({ key }) => ({ key, due: getPassReminderDueAt(dueDate) }))
        )
      );
    }
  );
  const checks =
    visits === null
      ? []
      : cursors.flatMap(({ source, sweptUntil, windowStartsAt }) =>
          windowStartsAt === null
            ? [nextActivityCheck(source, sweptUntil, visits)]
            : []
        );
  const [work] = yield* outstandingWork(
    db,
    at,
    kinds,
    [...pages, ...reminders.flat()],
    checks
  );
  return {
    visits,
    oldest: work?.oldest ?? null,
    next: work?.next ?? null,
    stuck: work?.stuck ?? 0,
  };
});

export const nextPlannerNeed = (
  db: WorkspaceDatabaseClient,
  at: Temporal.Instant,
  kinds: readonly AutomationWorkUnitKind[]
) =>
  plannerDemand(db, at, kinds).pipe(
    Effect.tap(({ stuck }) =>
      Effect.logError("Outstanding work left to scheduled recovery", {
        job: "workspace-email-automations",
        count: stuck,
      }).pipe(Effect.when(Effect.succeed(stuck > 0)))
    ),
    Effect.map(({ next }) => Option.fromNullishOr(next))
  );

const newer = alias(versions, "newer_version");

/**
 * Dotypos alone knows the live boundaries. A counted booking may move at
 * any time. Coalesce every possible boundary onto the first intake tick,
 * only while an accepting visit trigger and a counted booking coexist.
 */
export const visitDemand = (db: WorkspaceDatabaseClient) =>
  db
    .select({
      since:
        sql`min(greatest(${automations.acceptingSince},${versions.activatedAt}))`.mapWith(
          versions.activatedAt
        ),
    })
    .from(automations)
    .innerJoin(campaigns, eq(campaigns.id, automations.campaignId))
    .innerJoin(versions, eq(versions.campaignId, automations.campaignId))
    .leftJoin(
      customerEventSweeps,
      eq(customerEventSweeps.source, "reservation-activity")
    )
    .where(
      and(
        acceptingEvents,
        inArray(versions.triggerKind, [
          "ReservationStarted",
          "ReservationFinished",
        ]),
        // An edit can replace a visit trigger before its last window is
        // swept. Keep that version in scope through the first covering page.
        notExists(
          db
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.campaignId, versions.campaignId),
                gt(newer.activatedAt, versions.activatedAt),
                lte(
                  newer.activatedAt,
                  sql`greatest(${automations.acceptingSince},${customerEventSweeps.sweptUntil})`
                )
              )
            )
        ),
        exists(
          db
            .select({ id: workspaceReservations.id })
            .from(workspaceReservations)
            .where(countedReservationCondition)
        )
      )
    )
    .pipe(Effect.map(([row]) => row?.since ?? null));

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

/** One snapshot, no locks, no selection caps. Retry each overdue row before
 * taking the minimum so a stuck row never hides an earlier future deadline. */
const outstandingWork = (
  db: WorkspaceDatabaseClient,
  at: Temporal.Instant,
  kinds: readonly AutomationWorkUnitKind[],
  pages: readonly PageDeadline[],
  checks: readonly Temporal.Instant[]
) => {
  const work = [
    db
      .select(deadline(automations.nextFireAt))
      .from(automations)
      .innerJoin(campaigns, eq(campaigns.id, automations.campaignId))
      .where(scheduleCanEnter(db)),
    db
      .select(
        deadline(sql`case when ${timerRun} then ${tick(runs.dueAt)}
          when ${fires.createdAt} is not null and ${sendRun}
            then greatest(${runs.stepEnteredAt}, ${fires.createdAt} + ${entryWait.hours} * interval '1 hour')
          else ${runs.stepEnteredAt} end`)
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
    db
      .select(
        deadline(
          sql`case when ${claimedUnit} then ${units.claimExpiresAt}
            when ${enqueuedUnit} and (${markedForDrop}) then ${units.cancelRequestedAt}
            when ${enqueuedUnit} then coalesce(${units.enqueuedAt}, ${units.createdAt})
              + ${unclaimedResendAfter.minutes} * interval '1 minute' + interval '1 microsecond'
            else ${units.createdAt} end`,
          units.createdAt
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
      ),
    ...eventWork(db, at),
    ...pageWork(pages),
    ...checks.map((due) => sql`select ${instant(due)},${instant(due)}`),
  ];
  return db
    .select({
      oldest: sql`min(due)`.mapWith(units.createdAt),
      next: sql`min(case when due <= ${instant(at)} then ${instant(at.add(retry))} else due end) filter(where since > ${instant(at.subtract(stale))})`.mapWith(
        units.createdAt
      ),
      stuck:
        sql`count(*) filter(where since <= ${instant(at.subtract(stale))})::int`.mapWith(
          Number
        ),
    })
    .from(sql`(${sql.join(work, sql` union all `)}) deadlines`);
};

const eventWork = (db: WorkspaceDatabaseClient, at: Temporal.Instant) => {
  const accepting = acceptsCustomerEvents(db);
  const missing = missingCustomerEvents(db, at);
  return [
    db
      .select(
        deadline(
          sql`greatest(${tick(customerEvents.occurredAt)},${customerEvents.recordedAt})`
        )
      )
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
