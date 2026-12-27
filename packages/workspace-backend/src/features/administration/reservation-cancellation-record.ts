import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../db/database.service";
import {
  releaseReservedEntryPackClaim,
  returnSpentEntryPackClaim,
} from "../passes/backend/entry-pack-redemption";
import {
  findCancellationRequestedAt,
  isByEndOfDay,
} from "../reservation/backend/dotypos-cancellation";
import {
  appendReservationAuditEvent,
  type ReservationAuditAttempt,
} from "../reservation/backend/reservation-audit";
import type { ClaimedReservation } from "../reservation/backend/workspace-reservation.repository";

/** In the claim's transaction: which administrator claimed what. */
export const recordOperatorCancellationClaim = Effect.fnUntraced(
  function* (input: {
    readonly audit: ReservationAuditAttempt;
    readonly claimed: Pick<ClaimedReservation, "id" | "stateBeforeClaim">;
    readonly forcedPendingPayment: boolean;
  }) {
    const { id, stateBeforeClaim } = input.claimed;
    const initialReason = input.forcedPendingPayment
      ? "forced_pending_payment_cancellation"
      : "operator_cancellation";
    switch (stateBeforeClaim) {
      case "held":
      case "hold_expired":
      case "confirmed":
      case "cancelling":
      case "cancellation_failed":
        return yield* appendReservationAuditEvent(input.audit, {
          reservationId: id,
          beforeState: stateBeforeClaim,
          afterState: "cancelling",
          reason:
            stateBeforeClaim === "cancelling" ||
            stateBeforeClaim === "cancellation_failed"
              ? "cancellation_reclaimed"
              : initialReason,
        });
      default:
        return yield* Effect.die(
          "Cancellation claimed a reservation outside its allowed states."
        );
    }
  }
);

/**
 * In the transaction that completes a staff cancellation: its audit entry and
 * the Entry pack entry that paid the booking. An entry still held is released
 * whatever the payment did, because staff ended the payment too. A spent one
 * goes back to its pack when staff started the cancellation by the end of
 * `bookedDay`, or the booking is known to have been cancelled in Dotypos by
 * then; returns it when it can be used again.
 */
export const recordOperatorCancellation = Effect.fnUntraced(function* (input: {
  readonly audit: ReservationAuditAttempt;
  readonly id: WorkspaceReservationId;
  readonly cancelledAt: Temporal.Instant;
  /** The Prague day the booking starts on, as Dotypos holds it. */
  readonly bookedDay: Temporal.PlainDate;
  /** Dotypos cancelled the booking by the end of `bookedDay`. */
  readonly cancelledInDotyposInTime: boolean;
  /** Staff's answer that decided it; null when they were not asked. */
  readonly cancelledInTimeAnswer: boolean | null;
}) {
  const { db } = yield* WorkspaceTransaction;
  yield* appendReservationAuditEvent(input.audit, {
    reservationId: input.id,
    beforeState: "cancelling",
    afterState: "cancelled",
    reason: "cancellation_completed",
    cancelledInTime: input.cancelledInTimeAnswer,
  });
  yield* releaseReservedEntryPackClaim(input.id);
  const requestedAt = yield* findCancellationRequestedAt(db, input.id);
  return input.cancelledInDotyposInTime ||
    isByEndOfDay(requestedAt ?? input.cancelledAt, input.bookedDay)
    ? yield* returnSpentEntryPackClaim(input.id)
    : null;
});

/** In the transaction that marks a staff cancellation failed: its audit entry. */
export const recordOperatorCancellationFailure = (input: {
  readonly audit: ReservationAuditAttempt;
  readonly id: WorkspaceReservationId;
  readonly step: "dotypos" | "record";
}) =>
  appendReservationAuditEvent(input.audit, {
    reservationId: input.id,
    beforeState: "cancelling",
    afterState: "cancellation_failed",
    reason:
      input.step === "dotypos"
        ? "provider_cancellation_failed"
        : "local_cancellation_failed",
  });
