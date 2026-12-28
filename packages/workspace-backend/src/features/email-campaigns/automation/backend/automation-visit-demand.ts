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

type Cursor = typeof customerEventSweeps.$inferSelect;

// Only a fresh window can respond to a new visit. An open page has
// separate unit recovery and never blocks the other source.
const availableSweeps = (cursors: readonly Cursor[], since: Temporal.Instant) =>
  cursors.flatMap(({ source, sweptUntil, nextPage }) =>
    nextPage === null
      ? [
          {
            source,
            sweptUntil,
            opensAt: nextActivityCheck(source, sweptUntil, since),
          },
        ]
      : []
  );
type Sweep = ReturnType<typeof availableSweeps>[number];

// A clock sweep chains through lagging six-hour windows. Reconciliation
// opens just one window, whose lookback moves with the check instant.
const sweepStart = (sweep: Sweep, at: Temporal.Instant) =>
  Option.getOrUndefined(
    dueReservationActivityWindow(sweep.source, sweep.sweptUntil, at)
  )?.startsAt;

const firstWindowStart = (sweeps: readonly Sweep[], at: Temporal.Instant) =>
  sweeps
    .flatMap((sweep) => {
      const start = sweepStart(
        sweep,
        Temporal.Instant.compare(sweep.opensAt, at) > 0 ? sweep.opensAt : at
      );
      return start ? [start] : [];
    })
    .sort(Temporal.Instant.compare)[0];

type VisitCheck =
  | "capture"
  | { readonly lastPlannedAt: Temporal.Instant | null };

// Both planning and forecasting ask when a fresh sweep can reach this
// occurrence. A source may be open for other work, or not yet eligible.
// Recheck the window at that instant: the hourly lookback can age past it.
const captureAt = (
  sweeps: readonly Sweep[],
  boundary: Temporal.Instant,
  tick: Temporal.Instant,
  at: Temporal.Instant,
  mode: VisitCheck
) => {
  let earliest: Temporal.Instant | undefined;
  for (const sweep of sweeps) {
    const eligible =
      Temporal.Instant.compare(tick, sweep.opensAt) > 0 ? tick : sweep.opensAt;
    let check = Temporal.Instant.compare(eligible, at) > 0 ? eligible : at;
    if (mode === "capture" && Temporal.Instant.compare(check, at) > 0) continue;
    if (
      mode !== "capture" &&
      mode.lastPlannedAt &&
      Temporal.Instant.compare(eligible, mode.lastPlannedAt) <= 0
    )
      check = at.add({ minutes: recoveryRetryMinutes });
    if (earliest && Temporal.Instant.compare(check, earliest) >= 0) continue;
    const start = sweepStart(sweep, check);
    if (start && Temporal.Instant.compare(boundary, start) > 0)
      earliest = check;
  }
  return earliest;
};

/** An edit ends its predecessor's eligibility at the edit instant. Keep
 * that version until its last eligible window has actually been swept. */
export const visitDemand = Effect.fn("AutomationPlanner.visitDemand")(
  function* (
    db: WorkspaceDatabaseClient,
    cursors: readonly Cursor[],
    at: Temporal.Instant
  ) {
    const start = firstWindowStart(availableSweeps(cursors, at), at);
    const covered = start
      ? sql`${sql.param(start, customerEventSweeps.sweptUntil)}::timestamptz`
      : sql`null`;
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
      .groupBy(versions.id, automations.acceptingSince)
      .having(
        sql`min(${newer.activatedAt}) is null or min(${newer.activatedAt}) > greatest(${since},${covered})`
      )
      .orderBy(since);
    const [first] = periods;
    return first
      ? {
          since: first.since,
          periods,
          sweeps: availableSweeps(cursors, first.since),
        }
      : null;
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
    const cursors = yield* db.select().from(customerEventSweeps);
    const demand = yield* visitDemand(db, cursors, at);
    if (!demand) return null;
    // The forecast after the sweeps owns failure tracking and retries.
    const result = yield* visitDeadline(db, visits, demand, at, "capture");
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
    at: Temporal.Instant,
    mode: VisitCheck
  ) {
    const sweeps = demand.sweeps.filter(
      (sweep) =>
        mode !== "capture" || Temporal.Instant.compare(sweep.opensAt, at) <= 0
    );
    const covered = firstWindowStart(sweeps, at);
    if (!covered) return noRecoveryNeeded;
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
    let earliest: number | null = null;
    let outstanding = 0;
    let agedOut = 0;
    const cutoff = at.subtract({ hours: 24 });
    let page: number | undefined = 1;
    while (page !== undefined) {
      const result: Effect.Success<ReturnType<typeof visits.activeDuring>> =
        yield* visits.activeDuring(window, page);
      // The outbox can contain an occurrence before its rounded tick.
      // Group by deadline so already captured work never owns a wake.
      const occurrences = new Map<number | null, (SQL | undefined)[]>();
      for (const visit of result.visits) {
        for (const { kind, at: boundary } of eligible(visit, demand)) {
          if (
            Temporal.Instant.compare(boundary, covered) <= 0 ||
            Temporal.Instant.compare(boundary, horizon) > 0
          )
            continue;
          const tick = automationTickAtOrAfter(boundary);
          const check = captureAt(sweeps, boundary, tick, at, mode);
          if (!check) continue;
          const due =
            mode !== "capture" && Temporal.Instant.compare(tick, cutoff) <= 0
              ? null
              : check.epochMilliseconds;
          if (Temporal.Instant.compare(boundary, at) > 0) {
            outstanding++;
            if (due !== null) earliest = Math.min(earliest ?? due, due);
            continue;
          }
          const group = occurrences.get(due) ?? [];
          group.push(
            and(
              eq(
                customerEvents.workspaceReservationId,
                visit.workspaceReservationId
              ),
              eq(customerEvents.kind, kind),
              eq(customerEvents.occurredAt, boundary)
            )
          );
          occurrences.set(due, group);
        }
      }
      for (const [due, group] of occurrences) {
        const missing = yield* missingOccurrences(db, group);
        if (!missing) continue;
        if (due === null) agedOut += missing;
        else {
          outstanding += missing;
          earliest = Math.min(earliest ?? due, due);
        }
      }
      if (mode === "capture" && earliest !== null) break;
      page = Option.getOrUndefined(result.nextPage);
    }
    return {
      outstanding: outstanding + agedOut,
      agedOut,
      due: earliest,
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
    at: Temporal.Instant,
    planner: {
      readonly lastPlannedAt: Temporal.Instant | null;
      readonly lookupFailedAt: Temporal.Instant | null;
    }
  ) {
    // With no free cursor, no lookup ran. Leave an existing provider
    // failure budget intact while page recovery owns the next wake.
    if (demand && !demand.sweeps.length) return noRecoveryNeeded;
    const failedAt = planner.lookupFailedAt;
    // Leave headroom for database reads and failure bookkeeping inside the 20s deadline.
    const result = demand
      ? yield* visitDeadline(db, visits, demand, at, planner)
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
