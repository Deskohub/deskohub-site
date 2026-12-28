import { automationTickAtOrAfter } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import { and, eq, exists, gt, inArray, min, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Option } from "effect";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import {
  emailCampaignAutomations as automations,
  emailCampaigns as campaigns,
  customerEventSweeps,
  emailCampaignAutomationEngine as engine,
  emailCampaignAutomationVersions as versions,
  workspaceReservations,
} from "../../../../db/schema";
import {
  countedReservationCondition,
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

/** Read every page. Dotypos pages are not ordered by the boundary a
 * particular version needs. ReservationVisits joins only counted bookings. */
const visitDeadline = Effect.fn("AutomationPlanner.visitDeadline")(function* (
  visits: ReservationVisits["Service"],
  demand: VisitDemand,
  covered: Temporal.Instant,
  at: Temporal.Instant
) {
  const horizon = at.add({ hours: 7 });
  const window = {
    startsAt:
      Temporal.Instant.compare(covered, demand.since) < 0
        ? demand.since.subtract({ milliseconds: 1 })
        : covered,
    endsAt: horizon.add({ milliseconds: 1 }),
  };
  if (Temporal.Instant.compare(window.startsAt, window.endsAt) >= 0)
    return null;
  let earliest: Temporal.Instant | null = null;
  let page: number | undefined = 1;
  while (page !== undefined) {
    const result: Effect.Success<ReturnType<typeof visits.activeDuring>> =
      yield* visits.activeDuring(window, page);
    for (const visit of result.visits) {
      if (visit.status !== "active") continue;
      for (const period of demand.periods) {
        const boundary =
          period.kind === "ReservationStarted" ? visit.startsAt : visit.endsAt;
        if (
          Temporal.Instant.compare(boundary, covered) <= 0 ||
          Temporal.Instant.compare(boundary, period.since) < 0 ||
          (period.until &&
            Temporal.Instant.compare(boundary, period.until) >= 0) ||
          Temporal.Instant.compare(boundary, horizon) > 0
        )
          continue;
        const tick = automationTickAtOrAfter(boundary);
        if (earliest === null || Temporal.Instant.compare(tick, earliest) < 0)
          earliest = tick;
      }
    }
    page = Option.getOrUndefined(result.nextPage);
  }
  return earliest && Temporal.Instant.compare(earliest, at) < 0 ? at : earliest;
});

/** A failed forecast must not mask a timer or restart its retry budget
 * when Cloud Run switches instances. Store no visit times or customer data. */
export const nextVisitNeed = Effect.fn("AutomationPlanner.nextVisitNeed")(
  function* (
    db: WorkspaceDatabaseClient,
    visits: ReservationVisits["Service"],
    demand: VisitDemand | null,
    covered: Temporal.Instant,
    at: Temporal.Instant,
    failedAt: Temporal.Instant | null
  ) {
    const result = demand
      ? yield* visitDeadline(visits, demand, covered, at).pipe(
          Effect.timeout("2 minutes"),
          Effect.option
        )
      : Option.some(null);
    if (Option.isSome(result)) {
      if (failedAt)
        yield* db
          .update(engine)
          .set({ visitLookupFailedAt: null })
          .where(
            and(eq(engine.id, 1), eq(engine.visitLookupFailedAt, failedAt))
          );
      return result.value;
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
    yield* Effect.logError("Automation visit lookup failed", {
      job: "workspace-email-automations",
      retry,
    });
    if (!retry) return null;
    const next = at.add({ minutes: 15 });
    return Temporal.Instant.compare(next, cutoff) < 0 ? next : cutoff;
  }
);
