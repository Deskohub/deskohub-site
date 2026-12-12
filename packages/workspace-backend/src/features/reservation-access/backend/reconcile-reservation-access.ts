import { type DotyposReservationId, DotyposService } from "@deskohub/dotypos";
import { and, eq, inArray } from "drizzle-orm";
import { Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  reservationAccessGrants,
  workspaceReservations,
} from "../../../db/schema";
import { ReservationFulfillment } from "../../checkout/backend/fulfillment/reservation-fulfillment.service";
import { decodeBookedReservation } from "../../reservation/backend/booked-reservation";
import { getIgloohomeAccessEnd } from "./igloohome-access-window";
import { ReservationAccessRepository } from "./reservation-access.repository";
import {
  ReservationAccessIssuanceError,
  ReservationAccessService,
} from "./reservation-access.service";

/** Reconcile the current grant against the authoritative Dotypos booking. */
export const reconcileReservationAccess = Effect.fn(
  "reservationAccess.reconcile"
)(function* (dotyposId: DotyposReservationId, now: Temporal.Instant) {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const access = yield* ReservationAccessService;
  const grants = yield* ReservationAccessRepository;
  const fulfillment = yield* ReservationFulfillment;

  const [row] = yield* db
    .select({
      reservationId: workspaceReservations.id,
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
        eq(workspaceReservations.dotyposReservationId, dotyposId)
      )
    )
    .limit(1);
  if (!row) return;

  const bookings = yield* dotypos.getReservationsByIds([dotyposId]);
  const record = bookings.get(dotyposId);
  const pinMayStillWork =
    row.grantState === "issued" &&
    Temporal.Instant.compare(
      getIgloohomeAccessEnd(row.accessEndsAt).toInstant(),
      now
    ) > 0;
  if (row.reservationState === "cancelled" || record?.status === "CANCELLED") {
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
});

/** Keep provider errors and credentials out of webhook logs. */
export const logReservationReconciliationFailure = (
  cause: Effect.Error<ReturnType<typeof reconcileReservationAccess>>
) => {
  if (cause instanceof ReservationAccessIssuanceError) {
    const details = {
      reason: cause._tag,
      outcome: cause.outcome,
      provisioning: cause.provisioning,
      refusal: cause.refusal,
    };
    if (cause.provisioning === "in_progress") {
      return Effect.logInfo(
        "Dotypos reservation access issuance already in progress",
        details
      );
    }
    return Effect.logWarning(
      "Dotypos reservation access reconciliation failed",
      details
    );
  }
  return Effect.logWarning("Dotypos reservation access reconciliation failed", {
    reason: cause._tag,
  });
};
