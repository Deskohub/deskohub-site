import { DotyposService } from "@deskohub/dotypos";
import { and, eq, gt, inArray, or } from "drizzle-orm";
import { Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { equalsAny } from "../../../db/equals-any";
import {
  reservationAccessGrants,
  workspaceReservations,
} from "../../../db/schema";
import { ReservationFulfillment } from "../../checkout/backend/fulfillment/reservation-fulfillment.service";
import { decodeBookedReservation } from "../../reservation/backend/booked-reservation";
import { ReservationAccessRepository } from "./reservation-access.repository";
import { ReservationAccessService } from "./reservation-access.service";

/** Dotypos can change a booking without calling Workspace. Reconcile both
 * live grants and upcoming bookings whose previous grant has already ended. */
export const reconcileReservationAccess = Effect.fn(
  "reservationAccess.reconcile"
)(function* (now: Temporal.Instant) {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const access = yield* ReservationAccessService;
  const grants = yield* ReservationAccessRepository;
  const fulfillment = yield* ReservationFulfillment;

  // A bookable AlgoPIN window spans at most 28 days. Include reservations
  // that started within that window and are still active in Dotypos.
  const upcoming = yield* dotypos.listReservations({
    startsAtOrAfter: now.subtract({ hours: 672 }).toString(),
  });
  const activeIds = upcoming.flatMap((record) => {
    if (!record.id || record.status !== "CONFIRMED") return [];
    const { end } = decodeBookedReservation(record);
    return Option.isSome(end) && Temporal.Instant.compare(end.value, now) > 0
      ? [record.id]
      : [];
  });
  const rows = yield* db
    .select({
      reservationId: workspaceReservations.id,
      dotyposId: workspaceReservations.dotyposReservationId,
      fulfillmentState: workspaceReservations.fulfillmentState,
      grantId: reservationAccessGrants.id,
      grantState: reservationAccessGrants.state,
      startsAt: reservationAccessGrants.scheduledAccessStartsAt,
      endsAt: reservationAccessGrants.accessEndsAt,
    })
    .from(reservationAccessGrants)
    .innerJoin(
      workspaceReservations,
      eq(
        workspaceReservations.id,
        reservationAccessGrants.workspaceReservationId
      )
    )
    .where(
      and(
        eq(workspaceReservations.reservationState, "confirmed"),
        eq(workspaceReservations.paymentState, "paid"),
        inArray(reservationAccessGrants.state, ["issued", "pending", "failed"]),
        or(
          gt(reservationAccessGrants.accessEndsAt, now),
          activeIds.length
            ? equalsAny(workspaceReservations.dotyposReservationId, activeIds)
            : undefined
        )
      )
    );
  const bookings = yield* dotypos.getReservationsByIds(
    rows.flatMap(({ dotyposId }) => (dotyposId ? [dotyposId] : []))
  );

  yield* Effect.forEach(
    rows,
    Effect.fnUntraced(
      function* (row) {
        if (!row.dotyposId) return;
        const record = bookings.get(row.dotyposId);
        if (!record) return;
        if (record.status === "CANCELLED" && row.grantState === "issued") {
          // A provider cancellation closes the access page immediately. Keep
          // the grant visible for physical removal until the PIN expires.
          if (Temporal.Instant.compare(row.endsAt, now) > 0) {
            yield* grants.markUncertain({
              id: row.grantId,
              reservationId: row.reservationId,
              failureCode: "dotypos_reservation_cancelled",
              failedAt: now,
            });
          }
          return;
        }
        if (record.status !== "CONFIRMED") return;
        const interval = decodeBookedReservation(record).occupiedInterval;
        if (Option.isNone(interval)) return;
        const { startsAt, endsAt } = interval.value;
        if (Temporal.Instant.compare(endsAt, now) <= 0) {
          if (
            row.grantState === "issued" &&
            Temporal.Instant.compare(row.endsAt, now) > 0
          ) {
            yield* grants.markUncertain({
              id: row.grantId,
              reservationId: row.reservationId,
              failureCode: "dotypos_reservation_ended",
              failedAt: now,
            });
          }
          return;
        }

        const timingChanged =
          !row.startsAt.equals(startsAt) || !row.endsAt.equals(endsAt);
        if (timingChanged || row.grantState !== "issued") {
          yield* access.issueForReservation({
            reservationId: row.reservationId,
            reservedFrom: startsAt,
            reservedUntil: endsAt,
          });
        }
        if (
          timingChanged ||
          row.fulfillmentState === "not_started" ||
          row.fulfillmentState === "failed"
        ) {
          yield* fulfillment.run(row.reservationId);
        }
      },
      (effect, row) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Reservation access reconciliation failed", {
              reservationId: row.reservationId,
              reason: cause._tag,
            })
          )
        )
    ),
    { concurrency: 3, discard: true }
  );
  return { checked: rows.length };
});
