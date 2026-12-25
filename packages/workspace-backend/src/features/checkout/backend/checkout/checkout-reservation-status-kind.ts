import type { CheckoutStatusKind } from "@deskohub/workspace-domain/features/checkout/checkout-status-kind";
import type { LatePaymentRecovery, PaymentState } from "../../../../db/schema";
import { fulfillmentGracePeriod } from "../../../reservation/backend/access-update-failure";
import type { WorkspaceReservation } from "../../../reservation/backend/workspace-reservation.repository";
import { isFulfilledReservation } from "../../../reservation/fulfilled-reservation";

export type CheckoutReservationStatusKind = Exclude<
  CheckoutStatusKind,
  "not_found"
>;

type StatusKindReservation = Pick<
  WorkspaceReservation,
  | "fulfilledAt"
  | "fulfillmentState"
  | "paidAt"
  | "paymentState"
  | "reservationState"
>;

export const toCheckoutStatusKind = (
  reservation: StatusKindReservation,
  now: Temporal.Instant
): CheckoutReservationStatusKind =>
  reservation.paymentState === "paid"
    ? getPaidStatusKind(reservation, now)
    : unpaidStatusKinds[reservation.paymentState];

const unpaidStatusKinds = {
  not_started: "created",
  pending: "pending",
  failed: "payment_failed",
  cancelled: "cancelled",
  expired: "expired",
} as const satisfies Record<
  Exclude<PaymentState, "paid">,
  CheckoutReservationStatusKind
>;

const getPaidStatusKind = (
  reservation: StatusKindReservation,
  now: Temporal.Instant
): CheckoutReservationStatusKind => {
  // The status page tells the state of a finished booking's new access
  // details from its fulfillment status (`getAccessUpdate`).
  if (isFulfilledReservation(reservation)) return "fulfilled";
  const isOverdue = isPaidFulfillmentOverdue(reservation, now);
  switch (reservation.fulfillmentState) {
    case "fulfilled":
      return "fulfilled";
    case "failed":
      return "fulfillment_failed";
    case "awaiting_delivery":
      if (reservation.reservationState === "confirmed") {
        return isOverdue ? "paid_delivery_delayed" : "paid_awaiting_delivery";
      }
      return getPaidWaitingStatusKind(isOverdue);
    case "processing":
    case "not_started":
      return getPaidWaitingStatusKind(isOverdue);
  }
};

/** The status page then stops promising completion and offers support. */
const isPaidFulfillmentOverdue = (
  reservation: Pick<WorkspaceReservation, "paidAt">,
  now: Temporal.Instant
) =>
  !!reservation.paidAt &&
  Temporal.Instant.compare(
    now,
    reservation.paidAt.add(fulfillmentGracePeriod)
  ) >= 0;

const getPaidWaitingStatusKind = (isOverdue: boolean) =>
  isOverdue ? "paid_fulfillment_delayed" : "paid_waiting_fulfillment";

const latePaymentStatusKinds = {
  pending: "late_payment_checking",
  processing: "late_payment_checking",
  refund_required: "late_payment_refund",
  review_required: "late_payment_review",
} as const satisfies Record<
  Exclude<LatePaymentRecovery["state"], "recovered">,
  CheckoutReservationStatusKind
>;

/**
 * A late payment takes over the customer status until recovery confirms the
 * reservation. A refund for an older attempt does not hide a reservation that
 * its active attempt has paid. Once a replacement released the hold, nothing is
 * left to check: the open recovery refunds the money. Until then staff may still
 * have confirmed that hold in Dotypos.
 */
export const getLatePaymentStatusKind = (
  reservation: Pick<
    WorkspaceReservation,
    | "activePaymentAttemptId"
    | "cancellationCause"
    | "paymentState"
    | "reservationState"
  >,
  recovery: Pick<LatePaymentRecovery, "state" | "paymentAttemptId"> | null
): CheckoutReservationStatusKind | undefined => {
  if (!recovery || recovery.state === "recovered") return undefined;
  if (
    recovery.paymentAttemptId !== reservation.activePaymentAttemptId &&
    reservation.paymentState === "paid"
  ) {
    return undefined;
  }
  if (
    reservation.reservationState === "cancelled" &&
    reservation.cancellationCause === "checkout_superseded" &&
    recovery.state !== "review_required"
  ) {
    return "late_payment_refund";
  }
  return latePaymentStatusKinds[recovery.state];
};
