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
import {
  getIgloohomeAccessEnd,
  maximumHourlyAlgoPinDurationHours,
} from "./igloohome-access-window";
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
  const upcoming = yield* dotypos
    .listReservations({
      startsAtOrAfter: now
        .subtract({ hours: maximumHourlyAlgoPinDurationHours })
        .toString(),
    })
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not discover moved Dotypos bookings; checking known grants",
          {
            reason: cause._tag,
          }
        ).pipe(Effect.as([]))
      )
    );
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
      reservationState: workspaceReservations.reservationState,
      passId: workspaceReservations.passId,
      fulfillmentState: workspaceReservations.fulfillmentState,
      grantId: reservationAccessGrants.id,
      grantState: reservationAccessGrants.state,
      scheduledAccessStartsAt: reservationAccessGrants.scheduledAccessStartsAt,
      accessStartsAt: reservationAccessGrants.accessStartsAt,
      accessEndsAt: reservationAccessGrants.accessEndsAt,
      providerCredentialId: reservationAccessGrants.providerCredentialId,
      issuedAt: reservationAccessGrants.issuedAt,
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
        inArray(workspaceReservations.reservationState, [
          "confirmed",
          "cancelled",
        ]),
        eq(workspaceReservations.paymentState, "paid"),
        inArray(reservationAccessGrants.state, ["issued", "pending", "failed"]),
        or(
          gt(reservationAccessGrants.accessEndsAt, now.subtract({ hours: 1 })),
          activeIds.length
            ? equalsAny(workspaceReservations.dotyposReservationId, activeIds)
            : undefined
        )
      )
    );
  const bookings = yield* dotypos.getReservationsByIds(
    rows.flatMap(({ dotyposId, reservationState }) =>
      dotyposId && reservationState === "confirmed" ? [dotyposId] : []
    ),
    {
      concurrency: 3,
      onBatchFailure: (cause) =>
        Effect.logWarning(
          "Dotypos reservation access batch could not be loaded",
          {
            reason: cause._tag,
          }
        ),
    }
  );

  yield* Effect.forEach(
    rows,
    Effect.fnUntraced(
      function* (row) {
        const record = row.dotyposId ? bookings.get(row.dotyposId) : undefined;
        const pinMayStillWork =
          row.grantState === "issued" &&
          Temporal.Instant.compare(
            getIgloohomeAccessEnd(row.accessEndsAt).toInstant(),
            now
          ) > 0;
        if (
          row.reservationState === "cancelled" ||
          record?.status === "CANCELLED"
        ) {
          // A cancellation closes Workspace access immediately. Keep any
          // still-live credential visible for physical removal.
          if (pinMayStillWork) {
            yield* grants.markUncertain({
              id: row.grantId,
              reservationId: row.reservationId,
              failureCode: "dotypos_reservation_cancelled",
              failedAt: now,
              expectedIssued: row,
            });
          }
          return;
        }
        if (!record) {
          return yield* Effect.logWarning(
            "Reservation access booking was absent from the Dotypos read",
            {
              reservationId: row.reservationId,
            }
          );
        }
        // Pass access resolves and validates the entitlement's day bounds
        // on demand. A changed provider booking cannot move that entitlement.
        if (record.status !== "CONFIRMED" || row.passId) return;
        const interval = decodeBookedReservation(record).occupiedInterval;
        if (Option.isNone(interval)) return;
        const { startsAt, endsAt } = interval.value;
        const timingChanged =
          !row.scheduledAccessStartsAt.equals(startsAt) ||
          !row.accessEndsAt.equals(endsAt);
        if (Temporal.Instant.compare(endsAt, now) <= 0) {
          if (timingChanged && pinMayStillWork) {
            yield* grants.markUncertain({
              id: row.grantId,
              reservationId: row.reservationId,
              failureCode: "dotypos_reservation_ended",
              failedAt: now,
              expectedIssued: row,
            });
          }
          return;
        }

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
