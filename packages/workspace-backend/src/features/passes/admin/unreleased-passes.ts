import type { AdministrationUnreleasedPassType } from "@deskohub/workspace-admin-api";
import { ambiguousPassDayHoldCode } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import {
  and,
  asc,
  count,
  eq,
  gt,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { Clock, Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  passAdministrationChanges,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import {
  isPassDayReleaseDue,
  isUnlimitedPassReleaseDue,
} from "../backend/unlimited-pass-release-due";
import { heldUpBefore } from "./held-up";
import {
  readUnreleasedPassDays,
  type UnreleasedPassDay,
} from "./unreleased-pass-days";

/**
 * Ended an hour ago or more: its payment ran out, or staff's change to it
 * finished. Withdrawn passes are left out: the held-up withdrawals list those.
 */
const unreleasedPasses = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const before = yield* heldUpBefore;
  return and(
    eq(passPurchases.product, "unlimited"),
    ne(passPurchases.status, "withdrawn"),
    isUnlimitedPassReleaseDue(db),
    or(
      isNull(passPurchases.holdsExpireAt),
      lte(passPurchases.holdsExpireAt, before)
    ),
    notExists(
      db
        .select({ id: passAdministrationChanges.requestId })
        .from(passAdministrationChanges)
        .where(
          and(
            eq(passAdministrationChanges.passId, passPurchases.id),
            or(
              gt(passAdministrationChanges.completedAt, before),
              gt(passAdministrationChanges.failedAt, before)
            )
          )
        )
    )
  );
});

/**
 * How many ended passes still have bookings. Reads only the database, so it
 * can include a pass the list leaves out: one whose last booking staff moved
 * to a day its holder keeps.
 */
export const countUnreleasedPasses = Effect.fn(
  "administration.countUnreleasedPasses"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [unreleased] = yield* db
    .select({ total: count() })
    .from(passPurchases)
    .where(yield* unreleasedPasses);
  return unreleased?.total ?? 0;
});

/** How long the whole list waits for Dotypos. */
const dotyposWaitMillis = 10_000;

/** The days as the database has them, for when Dotypos can't be read. */
const readRecordedDays = Effect.fnUntraced(function* (
  passId: typeof passPurchases.$inferSelect.id
) {
  const { db } = yield* WorkspaceDatabase;
  const rows = yield* db
    .select({
      date: workspaceReservations.serviceDate,
      reason: sql<UnreleasedPassDay["reason"]>`case
        when ${workspaceReservations.dotyposReservationId} is not null
          or ${workspaceReservations.passDayHoldRequestedAt} is null then 'not-cancelled'
        when ${workspaceReservations.failureCode} = ${ambiguousPassDayHoldCode} then 'two-bookings'
        else 'booking-not-found' end`,
    })
    .from(workspaceReservations)
    .innerJoin(
      passPurchases,
      eq(passPurchases.id, workspaceReservations.passId)
    )
    .where(and(eq(workspaceReservations.passId, passId), isPassDayReleaseDue))
    .orderBy(asc(workspaceReservations.serviceDate));
  return rows.flatMap(({ date, reason }): UnreleasedPassDay[] =>
    date ? [{ date, reason, bookedOn: [] }] : []
  );
});

/**
 * Unpaid and cancelled Unlimited passes whose days should have been released by
 * now, and why each day wasn't, judged against Dotypos as withdrawals are. A
 * booking staff moved to a day the holder keeps rightly stays, so it is left
 * out, and so is a pass with nothing else left. Without an answer from Dotypos
 * a pass shows the days the database has, without their dates there.
 */
export const listUnreleasedPasses = Effect.fn(
  "administration.listUnreleasedPasses"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [counted, purchases] = yield* Effect.all([
    countUnreleasedPasses(),
    db
      .select()
      .from(passPurchases)
      .where(yield* unreleasedPasses)
      .orderBy(asc(passPurchases.createdAt), asc(passPurchases.id))
      .limit(20),
  ]);
  const startedAt = yield* Clock.currentTimeMillis;
  const judged = yield* Effect.forEach(
    purchases,
    Effect.fnUntraced(function* (purchase) {
      const waited = (yield* Clock.currentTimeMillis) - startedAt;
      const days = yield* readUnreleasedPassDays(purchase).pipe(
        Effect.timeout(Math.max(0, dotyposWaitMillis - waited)),
        Effect.catch(() => readRecordedDays(purchase.id))
      );
      return {
        passId: purchase.id,
        validFrom: purchase.validFrom,
        days: days.filter(({ reason }) => reason !== "moved-to-kept-day"),
      } satisfies AdministrationUnreleasedPassType;
    }),
    { concurrency: 5 }
  );
  const passes = judged.filter(({ days }) => days.length > 0);
  return { total: counted - (judged.length - passes.length), passes };
});
