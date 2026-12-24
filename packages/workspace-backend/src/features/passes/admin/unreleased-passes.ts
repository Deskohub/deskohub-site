import type { AdministrationUnreleasedPassType } from "@deskohub/workspace-admin-api";
import { ambiguousPassDayHoldCode } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { and, asc, count, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { passPurchases, workspaceReservations } from "../../../db/schema";
import {
  type PassDay,
  passDayBookedOn,
} from "../backend/settle-unlimited-pass-days";
import { findMarkedPassDayBookings } from "../backend/unlimited-pass-holds";
import {
  isPassDayReleaseDue,
  isUnlimitedPassReleaseDue,
} from "../backend/unlimited-pass-release-due";
import { heldUpBefore } from "./held-up";

/** Withdrawn passes are left out: the held-up withdrawals list those. */
const unreleasedPasses = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  return and(
    eq(passPurchases.product, "unlimited"),
    ne(passPurchases.status, "withdrawn"),
    isUnlimitedPassReleaseDue(db),
    or(
      isNull(passPurchases.holdsExpireAt),
      lte(passPurchases.holdsExpireAt, yield* heldUpBefore)
    )
  );
});

/** How many ended passes still have bookings. Reads only the database. */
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

const releaseReason = ({
  dotyposReservationId,
  failureCode,
  passDayHoldRequestedAt,
}: PassDay) => {
  if (dotyposReservationId || !passDayHoldRequestedAt) return "not-cancelled";
  return failureCode === ambiguousPassDayHoldCode
    ? "two-bookings"
    : "booking-not-found";
};

/**
 * Unpaid and cancelled Unlimited passes whose days should have been released by
 * now, and why each day wasn't. Dotypos is read only for the dates of a day's
 * two bookings; without an answer the day stays listed without them.
 */
export const listUnreleasedPasses = Effect.fn(
  "administration.listUnreleasedPasses"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [total, passes] = yield* Effect.all([
    countUnreleasedPasses(),
    db
      .select({ id: passPurchases.id, validFrom: passPurchases.validFrom })
      .from(passPurchases)
      .where(yield* unreleasedPasses)
      .orderBy(asc(passPurchases.createdAt), asc(passPurchases.id))
      .limit(20),
  ]);
  if (passes.length === 0) return { total, passes: [] };
  const days = (yield* db
    .select({ day: workspaceReservations })
    .from(workspaceReservations)
    .innerJoin(
      passPurchases,
      eq(passPurchases.id, workspaceReservations.passId)
    )
    .where(
      and(
        inArray(
          workspaceReservations.passId,
          passes.map(({ id }) => id)
        ),
        isPassDayReleaseDue
      )
    )
    .orderBy(asc(workspaceReservations.serviceDate)))
    .map(({ day }) => day)
    .filter(
      (day): day is PassDay =>
        day.serviceDate !== null && day.passDayTableId !== null
    );
  const doubled = yield* findMarkedPassDayBookings(
    days.filter((day) => releaseReason(day) === "two-bookings")
  ).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(
      (): Effect.Success<ReturnType<typeof findMarkedPassDayBookings>> =>
        new Map()
    )
  );
  return {
    total,
    passes: passes.map(
      ({ id, validFrom }) =>
        ({
          passId: id,
          validFrom,
          days: days
            .filter(({ passId }) => passId === id)
            .map((day) => ({
              date: day.serviceDate,
              reason: releaseReason(day),
              bookedOn: (doubled.get(day.id) ?? [])
                .filter(({ status }) => status !== "CANCELLED")
                .map((booking) => passDayBookedOn(day, booking))
                .toSorted(),
            })),
        }) satisfies AdministrationUnreleasedPassType
    ),
  };
});
