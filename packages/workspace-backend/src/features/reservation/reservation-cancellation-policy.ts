import type { WorkspaceReservationRow } from "../../db/schema";
import type { RequestedCancellationCause } from "./backend/workspace-reservation.repository";
import { isFulfilledReservation } from "./fulfilled-reservation";
import { staleProcessingCutoff } from "./fulfillment-run-staleness";

/** How long a `cancelling` claim stays its owner's before another may resume it. */
export const REQUESTED_CANCELLATION_RETRY_AFTER_MS = 60 * 1000;

/**
 * The fulfillment states of a first delivery that a cancellation waits for. An
 * operator's waits for the delivery's outcome, which decides whether the
 * booking is finished. A customer's withdrawal ends the contract whatever that
 * outcome is, and its report may never come, so it waits only for a run that
 * is sending the email now. A run without progress past
 * `staleProcessingCutoff` stalled or crashed, no other run takes over a
 * withdrawn booking, and one that resumes checks before it sends, so the
 * withdrawal stops waiting for it.
 */
export const cancellationBlockingDeliveries = {
  operator: ["processing", "awaiting_delivery"],
  customer_withdrawal: ["processing"],
} as const satisfies Record<
  RequestedCancellationCause,
  readonly WorkspaceReservationRow["fulfillmentState"][]
>;

/**
 * The first delivery still under way that the cancellation waits for. A
 * finished booking's new access details decide nothing, so they never block.
 */
export const getCancellationBlockingDelivery = (
  reservation: Pick<
    WorkspaceReservationRow,
    "fulfillmentState" | "fulfilledAt" | "updatedAt"
  >,
  cause: RequestedCancellationCause = "operator",
  now = Temporal.Now.instant()
) => {
  if (isFulfilledReservation(reservation)) return undefined;
  if (
    cause === "customer_withdrawal" &&
    reservation.fulfillmentState === "processing" &&
    Temporal.Instant.compare(
      reservation.updatedAt,
      staleProcessingCutoff(now)
    ) <= 0
  ) {
    return undefined;
  }
  return cancellationBlockingDeliveries[cause].find(
    (state) => state === reservation.fulfillmentState
  );
};

/**
 * Whether an administrator or the customer may cancel the reservation now: it
 * has a Dotypos booking, no first delivery the cause waits for, no pending
 * payment unless that is allowed, and is in a cancellable state or a stale
 * cancellation.
 */
export const canCancelReservation = (
  reservation: Pick<
    WorkspaceReservationRow,
    | "dotyposReservationId"
    | "fulfillmentState"
    | "fulfilledAt"
    | "paymentState"
    | "reservationState"
    | "updatedAt"
  >,
  now = Temporal.Now.instant(),
  allowPendingPayment = false,
  cause: RequestedCancellationCause = "operator"
) =>
  Boolean(reservation.dotyposReservationId?.trim()) &&
  getCancellationBlockingDelivery(reservation, cause, now) === undefined &&
  (allowPendingPayment || reservation.paymentState !== "pending") &&
  (["held", "hold_expired", "confirmed", "cancellation_failed"].includes(
    reservation.reservationState
  ) ||
    (reservation.reservationState === "cancelling" &&
      Temporal.Instant.compare(
        reservation.updatedAt,
        now.subtract({
          milliseconds: REQUESTED_CANCELLATION_RETRY_AFTER_MS,
        })
      ) <= 0));
