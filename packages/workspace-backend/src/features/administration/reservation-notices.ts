import type { DotyposCustomerId, DotyposReservation } from "@deskohub/dotypos";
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
  type ReservationStatusInput,
  refundOwed,
  restorationUnfinished,
} from "./reservation-status-facts";

/** The notice a reservation detail shows operators above its lifecycle. */
export type AdministrationReservationOperatorNotice = {
  readonly kind:
    | "late_payment_recovery_in_progress"
    | "late_payment_recovered"
    | "late_payment_recovery_review_required"
    | "late_payment_refunded"
    | "late_payment_refund_required"
    | "payment_review"
    | "confirmed_in_dotypos";
  readonly status: "error" | "success" | "warning";
};

type ReservationNoticeRow = ReservationStatusInput & {
  readonly dotyposCustomerId: DotyposCustomerId;
};

/** The booking as Dotypos holds it now, when it could be read. */
type DotyposBooking = Pick<DotyposReservation, "_customerId" | "status">;

/**
 * Workspace holds the reservation cancelled while Dotypos holds its booking
 * confirmed, so the table is taken for nobody. A restore that stopped after
 * confirming Dotypos leaves this. A pass day given to someone else keeps the
 * booking under another customer.
 */
const isConfirmedOnlyInDotypos = (
  row: ReservationNoticeRow,
  booking: DotyposBooking | null | undefined
) =>
  cancelled.holds(row) &&
  booking?.status === "CONFIRMED" &&
  booking._customerId === row.dotyposCustomerId;

/**
 * The operator notice of a reservation detail. A late payment being recovered
 * or waiting for a decision speaks first, then a booking only Dotypos still
 * holds confirmed. The notices of a settled recovery
 * name Nexi, so only a card payment gets them.
 */
export const getReservationOperatorNotice = (
  row: ReservationNoticeRow,
  {
    booking,
    nexiRecoveryState,
  }: {
    readonly booking: DotyposBooking | null | undefined;
    /** The latest late-payment recovery of a Nexi payment, if one ran. */
    readonly nexiRecoveryState: LatePaymentRecoveryState | undefined;
  }
): AdministrationReservationOperatorNotice | null => {
  if (latePaymentRecovering.holds(row)) {
    return { kind: "late_payment_recovery_in_progress", status: "warning" };
  }
  if (latePaymentNeedsReview.holds(row)) {
    return { kind: "late_payment_recovery_review_required", status: "error" };
  }
  if (isConfirmedOnlyInDotypos(row, booking)) {
    return { kind: "confirmed_in_dotypos", status: "error" };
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
 * The note beside a reservation's status in lists and details. A
 * booking only Dotypos holds confirmed comes first, unless a late payment
 * explains it: until staff settle that, the refund of its cancellation isn't
 * certain. Then a payment that still needs a refund, late-payment recovery, a
 * refund that ended the reservation, a payment outcome to review, a booking
 * Dotypos cancelled while Workspace still holds the reservation, and last
 * what a restore still owes the customer.
 */
export const getReservationStatusNote = (
  row: ReservationNoticeRow,
  {
    booking,
    refunded,
  }: {
    readonly booking: DotyposBooking | null | undefined;
    /** Some payment attempt was refunded. */
    readonly refunded: boolean;
  }
): AdministrationReservationStatusNote | null => {
  if (
    isConfirmedOnlyInDotypos(row, booking) &&
    !latePaymentRecovering.holds(row) &&
    !latePaymentNeedsReview.holds(row)
  ) {
    return "confirmed_in_dotypos";
  }
  if (refundOwed.holds(row)) return "needs_refund";
  if (latePaymentRecovering.holds(row)) return "recovery_in_progress";
  if (latePaymentNeedsReview.holds(row)) return "recovery_review";
  // A booking that stands isn't refunded: an extra payment on it was.
  if (refunded && getReservationProgress(row) === "cancelled") {
    return "refunded";
  }
  if (heldPaymentNeedsReview.holds(row)) return "payment_review";
  if (booking?.status === "CANCELLED" && !cancelled.holds(row)) {
    return "cancelled_in_dotypos";
  }
  return restorationUnfinished.holds(row) ? "restoration_unfinished" : null;
};
