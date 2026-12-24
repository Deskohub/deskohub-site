import type { DotyposReservation } from "@deskohub/dotypos";
import type { LatePaymentRecoveryState } from "@deskohub/workspace-backend/db/schema";
import type { AdministrationReservationStatusNote } from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import { getReservationProgress } from "./reservation-status";
import {
  cancelled,
  heldPaymentNeedsReview,
  latePaymentNeedsReview,
  latePaymentRecovering,
  latePaymentRefunded,
  latePaymentRefundOwed,
  providerMoneyUnsettled,
  type ReservationStatusInput,
  refundOwed,
} from "./reservation-status-facts";

/** The notice a reservation detail shows operators above its lifecycle. */
export type AdministrationReservationOperatorNotice = {
  readonly kind:
    | "late_payment_recovery_in_progress"
    | "late_payment_recovered"
    | "late_payment_recovery_review_required"
    | "late_payment_refunded"
    | "late_payment_refund_required"
    | "payment_review";
  readonly status: "error" | "success" | "warning";
};

/**
 * The operator notice of a reservation detail. A late payment being recovered
 * or waiting for a decision speaks first. The notices of a settled recovery
 * name Nexi, so only a card payment gets them.
 */
export const getReservationOperatorNotice = (
  row: ReservationStatusInput,
  /** The latest late-payment recovery of a Nexi payment, if one ran. */
  nexiRecoveryState: LatePaymentRecoveryState | undefined
): AdministrationReservationOperatorNotice | null => {
  if (latePaymentRecovering.holds(row)) {
    return { kind: "late_payment_recovery_in_progress", status: "warning" };
  }
  if (latePaymentNeedsReview.holds(row)) {
    return { kind: "late_payment_recovery_review_required", status: "error" };
  }
  if (nexiRecoveryState === "recovered") {
    return { kind: "late_payment_recovered", status: "success" };
  }
  // These say not to fulfill the reservation, which a booking paid by another
  // attempt still is.
  if (nexiRecoveryState === "refund_required" && cancelled.holds(row)) {
    if (latePaymentRefundOwed.holds(row)) {
      return { kind: "late_payment_refund_required", status: "error" };
    }
    if (latePaymentRefunded.holds(row)) {
      return { kind: "late_payment_refunded", status: "success" };
    }
  }
  return heldPaymentNeedsReview.holds(row)
    ? { kind: "payment_review", status: "warning" }
    : null;
};

/**
 * The note beside a reservation's status in lists and details. A payment that
 * still needs a refund comes first, then late-payment recovery, money staff
 * have to settle at the provider, a refund that ended the reservation, a
 * payment outcome to review, and last a booking Dotypos cancelled while Workspace still holds the reservation.
 */
export const getReservationStatusNote = (
  row: ReservationStatusInput,
  {
    dotyposStatus,
    refunded,
  }: {
    readonly dotyposStatus: DotyposReservation["status"] | undefined;
    /** Some payment attempt was refunded. */
    readonly refunded: boolean;
  }
): AdministrationReservationStatusNote | null => {
  if (refundOwed.holds(row)) return "needs_refund";
  if (latePaymentRecovering.holds(row)) return "recovery_in_progress";
  if (latePaymentNeedsReview.holds(row)) return "recovery_review";
  if (providerMoneyUnsettled.holds(row)) return "payment_review";
  // A booking that stands isn't refunded: an extra payment on it was.
  if (refunded && getReservationProgress(row) === "cancelled") {
    return "refunded";
  }
  if (heldPaymentNeedsReview.holds(row)) return "payment_review";
  return dotyposStatus === "CANCELLED" && !cancelled.holds(row)
    ? "cancelled_in_dotypos"
    : null;
};
