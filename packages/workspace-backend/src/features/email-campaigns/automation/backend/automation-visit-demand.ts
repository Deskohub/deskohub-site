import { automationTickAtOrAfter } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import {
  and,
  count,
  eq,
  exists,
  gt,
  inArray,
  min,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Option } from "effect";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import {
  noRecoveryNeeded,
  type RecoveryNeed,
  recoveryRetryMinutes,
} from "../../../../db/recovery-need";
import {
  emailCampaignAutomations as automations,
  emailCampaigns as campaigns,
  customerEventSweeps,
  customerEvents,
  emailCampaignAutomationEngine as engine,
  emailCampaignAutomationVersions as versions,
  workspaceReservations,
} from "../../../../db/schema";
import {
  dueReservationActivityWindow,
  nextActivityCheck,
} from "../../../reservation/backend/reservation-activity-sweep-window";
import {
  countedReservationCondition,
  type ReservationVisit,
  type ReservationVisits,
} from "../../../reservation/backend/reservation-visits.service";
import { acceptingEvents } from "./automation-planner-selection";

const newer = alias(versions, "newer_version");

/** An edit ends its predecessor's eligibility at the edit instant. Keep
 * that version until its last eligible window has actually been swept. */
export const visitDemand = Effect.fn("AutomationPlanner.visitDemand")(
  function* (db: WorkspaceDatabaseClient) {
    const since = sql`greatest(${automations.acceptingSince},${versions.activatedAt})`;
    const periods = yield* db
      .select({
        kind: versions.triggerKind,
        since: since.mapWith(versions.activatedAt),
        until: min(newer.activatedAt),
      })
      .from(automations)
      .innerJoin(campaigns, eq(campaigns.id, automations.campaignId))
      .innerJoin(versions, eq(versions.campaignId, automations.campaignId))
      .leftJoin(
        customerEventSweeps,
        eq(customerEventSweeps.source, "reservation-activity")
      )
      .leftJoin(
        newer,
        and(
          eq(newer.campaignId, versions.campaignId),
          gt(newer.activatedAt, versions.activatedAt)
        )
      )
      .where(
        and(
          acceptingEvents,
          inArray(versions.triggerKind, [
            "ReservationStarted",
            "ReservationFinished",
          ]),
          exists(
            db
              .select({ id: workspaceReservations.id })
              .from(workspaceReservations)
              .where(countedReservationCondition)
          )
        )
      )
      .groupBy(
        versions.id,
        automations.acceptingSince,
        customerEventSweeps.sweptUntil
      )
      .having(
        sql`min(${newer.activatedAt}) is null or min(${newer.activatedAt}) > greatest(${since},${customerEventSweeps.sweptUntil})`
      )
      .orderBy(since);
    const [first] = periods;
    return first ? { since: first.since, periods } : null;
  }
);

type VisitDemand = NonNullable<Effect.Success<ReturnType<typeof visitDemand>>>;

const boundaries = (visit: ReservationVisit) => {
  if (visit.status !== "active") return [];
  return [
    {
      trigger: "ReservationStarted",
      kind: "reservation-started",
      at: visit.startsAt,
    },
    {
      trigger: "ReservationFinished",
      kind: "reservation-finished",
      at: visit.endsAt,
    },
  ] as const;
};

const eligible = (visit: ReservationVisit, demand: VisitDemand) =>
  boundaries(visit).filter(({ trigger, at }) =>
    demand.periods.some(
      (period) =>
        period.kind === trigger &&
        Temporal.Instant.compare(at, period.since) >= 0 &&
        (!period.until || Temporal.Instant.compare(at, period.until) < 0)
    )
  );

/** A stale cursor alone must not start a queue delivery and its recovery
 * timer. Check for an uncaptured occurrence before opening a fresh window.
 * Include the hourly lookback for visits moved behind the clock cursor.
 * Never hold a transaction over the provider call. Open pages still resume. */
export const dueVisitCapture = Effect.fn("AutomationPlanner.dueVisitCapture")(
  function* (
    db: WorkspaceDatabaseClient,
    visits: ReservationVisits["Service"],
    at: Temporal.Instant
  ) {
    const demand = yield* visitDemand(db);
    if (!demand) return null;
    const cursors = yield* db.select().from(customerEventSweeps);
    const starts = cursors
      .flatMap((cursor) => {
        if (
          cursor.nextPage !== null ||
          Temporal.Instant.compare(
            nextActivityCheck(cursor.source, cursor.sweptUntil, demand.since),
            at
          ) > 0
        )
          return [];
        return Option.toArray(
          dueReservationActivityWindow(cursor.source, cursor.sweptUntil, at)
        ).map((window) => window.startsAt);
      })
      .sort(Temporal.Instant.compare);
    const start = starts[0];
    if (!start) return null;
    // The forecast after the sweeps owns failure tracking and retries.
    const result = yield* visitDeadline(
      db,
      visits,
      demand,
      start,
      at,
      "capture"
    );
    return result?.due === at.epochMilliseconds ? demand.since : null;
  }
);

// The hourly reconcile may already have recorded a visit ahead of the
// clock cursor. Only count occurrences still missing from the outbox.
const missingOccurrences = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  occurrences: readonly (SQL | undefined)[]
) {
  if (!occurrences.length) return 0;
  const [captured] = yield* db
    .select({ n: count() })
    .from(customerEvents)
    .where(or(...occurrences));
  return occurrences.length - (captured?.n ?? 0);
});

/** A capture check may stop at the first overdue occurrence. Forecasts
 * read every page because provider order does not imply boundary order. */
const visitDeadline = Effect.fn("AutomationPlanner.visitDeadline")(
  function* (
    db: WorkspaceDatabaseClient,
    visits: ReservationVisits["Service"],
    demand: VisitDemand,
    covered: Temporal.Instant,
    at: Temporal.Instant,
    mode: "capture" | { readonly lastPlannedAt: Temporal.Instant | null }
  ) {
    const horizon = mode === "capture" ? at : at.add({ hours: 7 });
    const window = {
      startsAt:
        Temporal.Instant.compare(covered, demand.since) < 0
          ? demand.since.subtract({ milliseconds: 1 })
          : covered,
      endsAt: horizon.add({ milliseconds: 1 }),
    };
    if (Temporal.Instant.compare(window.startsAt, window.endsAt) >= 0)
      return noRecoveryNeeded;
    let earliest: Temporal.Instant | null = null;
    let outstanding = 0;
    let agedOut = 0;
    const cutoff = at.subtract({ hours: 24 });
    let page: number | undefined = 1;
    while (page !== undefined) {
      const result: Effect.Success<ReturnType<typeof visits.activeDuring>> =
        yield* visits.activeDuring(window, page);
      const due: (SQL | undefined)[] = [];
      const retrying: (SQL | undefined)[] = [];
      const stale: (SQL | undefined)[] = [];
      for (const visit of result.visits) {
        for (const { kind, at: boundary } of eligible(visit, demand)) {
          if (
            Temporal.Instant.compare(boundary, covered) <= 0 ||
            Temporal.Instant.compare(boundary, horizon) > 0
          )
            continue;
          const tick = automationTickAtOrAfter(boundary);
          if (Temporal.Instant.compare(tick, at) <= 0) {
            // Keep overdue visits selectable on a sweep, but stop asking
            // for successors after a day even if the cursor is stuck.
            const occurrence = and(
              eq(
                customerEvents.workspaceReservationId,
                visit.workspaceReservationId
              ),
              eq(customerEvents.kind, kind),
              eq(customerEvents.occurredAt, boundary)
            );
            if (mode === "capture") due.push(occurrence);
            else if (Temporal.Instant.compare(tick, cutoff) <= 0)
              stale.push(occurrence);
            else if (
              mode.lastPlannedAt &&
              Temporal.Instant.compare(tick, mode.lastPlannedAt) <= 0
            )
              retrying.push(occurrence);
            else due.push(occurrence);
            continue;
          }
          outstanding++;
          if (earliest === null || Temporal.Instant.compare(tick, earliest) < 0)
            earliest = tick;
        }
      }
      agedOut += yield* missingOccurrences(db, stale);
      const missing = yield* missingOccurrences(db, due);
      if (missing > 0) {
        outstanding += missing;
        // First opportunity to capture, including a tick crossed while
        // the other sweeps ran. An open page is handled by the caller.
        earliest = at;
        if (mode === "capture") break;
      }
      const retries = yield* missingOccurrences(db, retrying);
      if (retries > 0) {
        outstanding += retries;
        // A sweep has already had its chance. Preserve earlier future ticks.
        const retry = at.add({ minutes: recoveryRetryMinutes });
        if (earliest === null || Temporal.Instant.compare(retry, earliest) < 0)
          earliest = retry;
      }
      page = Option.getOrUndefined(result.nextPage);
    }
    return {
      outstanding: outstanding + agedOut,
      agedOut,
      due: earliest?.epochMilliseconds ?? null,
    } satisfies RecoveryNeed;
  },
  Effect.timeout("8 seconds"),
  Effect.catchTags({
    ReservationVisitsUnavailable: () => Effect.succeed(null),
    TimeoutError: () => Effect.succeed(null),
  })
);

/** A failed forecast must not mask a timer or restart its retry budget
 * when Cloud Run switches instances. Store no visit times or customer data. */
export const nextVisitNeed = Effect.fn("AutomationPlanner.nextVisitNeed")(
  function* (
    db: WorkspaceDatabaseClient,
    visits: ReservationVisits["Service"],
    demand: VisitDemand | null,
    covered: Temporal.Instant,
    at: Temporal.Instant,
    planner: {
      readonly lastPlannedAt: Temporal.Instant | null;
      readonly lookupFailedAt: Temporal.Instant | null;
    }
  ) {
    const failedAt = planner.lookupFailedAt;
    // Leave headroom for database reads and failure bookkeeping inside the 20s deadline.
    const result = demand
      ? yield* visitDeadline(db, visits, demand, covered, at, planner)
      : noRecoveryNeeded;
    if (result) {
      if (failedAt)
        yield* db
          .update(engine)
          .set({ visitLookupFailedAt: null })
          .where(
            and(eq(engine.id, 1), eq(engine.visitLookupFailedAt, failedAt))
          );
      return result;
    }
    let since = failedAt;
    if (!since) {
      const [failure] = yield* db
        .update(engine)
        .set({
          visitLookupFailedAt: sql`coalesce(${engine.visitLookupFailedAt},${sql.param(at, engine.visitLookupFailedAt)}::timestamptz)`,
        })
        .where(eq(engine.id, 1))
        .returning({ since: engine.visitLookupFailedAt });
      since = failure?.since ?? at;
    }
    const cutoff = since.add({ hours: 24 });
    const retry = Temporal.Instant.compare(at, cutoff) < 0;
    if (retry)
      yield* Effect.logWarning("Automation visit lookup failed", {
        job: "workspace-email-automations",
        retry,
      });
    if (!retry) return { outstanding: 1, agedOut: 1, due: null };
    const next = at.add({ minutes: recoveryRetryMinutes });
    return {
      outstanding: 1,
      agedOut: 0,
      due: Math.min(next.epochMilliseconds, cutoff.epochMilliseconds),
    };
  }
);
