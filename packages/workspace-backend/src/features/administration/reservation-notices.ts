import type { DotyposCustomerId, DotyposReservation } from "@deskohub/dotypos";
import type { LatePaymentRecoveryState } from "@deskohub/workspace-backend/db/schema";
import type {
  AdministrationReservationRestorationNote,
  AdministrationReservationStatusNote,
} from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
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
    | "payment_review";
  readonly status: "error" | "success" | "warning";
};

type ReservationNoticeRow = ReservationStatusInput & {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly passId: OrderId | null;
};

/** The booking as Dotypos holds it now, when it could be read. */
type DotyposBooking = Pick<DotyposReservation, "_customerId" | "status">;

/**
 * Workspace holds the reservation cancelled while Dotypos holds its booking
 * confirmed, so the table is taken for nobody. A restore that stopped after
 * confirming Dotypos leaves this. A booking given to someone else is under
 * another customer. The day of an Unlimited pass can't be restored, and one
 * staff moved to a date that has passed stays in Dotypos on purpose.
 */
const isConfirmedOnlyInDotypos = (
  row: ReservationNoticeRow,
  booking: DotyposBooking | null | undefined
) =>
  row.passId === null &&
  cancelled.holds(row) &&
  booking?.status === "CONFIRMED" &&
  booking._customerId === row.dotyposCustomerId;

/**
 * The operator notice of a reservation detail. A late payment being recovered
 * or waiting for a decision speaks first. The notices of a settled recovery
 * name Nexi, so only a card payment gets them.
 */
export const getReservationOperatorNotice = (
  row: ReservationNoticeRow,
  {
    nexiRecoveryState,
  }: {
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

/** What Dotypos and the payments say about a reservation's note. */
type ReservationNoteEvidence = {
  readonly booking: DotyposBooking | null | undefined;
  /** Some payment attempt was refunded. */
  readonly refunded: boolean;
};

/**
 * The note beside a reservation's status in lists and details. A payment
 * that still needs a refund comes first, then late-payment recovery, money
 * staff have to settle at the provider, a refund that ended the reservation, a
 * payment outcome to review, and a booking Dotypos cancelled while Workspace
 * still holds the reservation.
 */
export const getReservationStatusNote = (
  row: ReservationNoticeRow,
  { booking, refunded }: ReservationNoteEvidence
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
  return booking?.status === "CANCELLED" && !cancelled.holds(row)
    ? "cancelled_in_dotypos"
    : null;
};

/**
 * What a restore left unfinished, shown in place of the status note. A
 * booking only Dotypos holds confirmed goes ahead of every status note,
 * unless a late payment explains it: until staff settle that, the refund of
 * its cancellation isn't certain. What a restore still owes the customer
 * waits until no status note is left.
 */
export const getReservationRestorationNote = (
  row: ReservationNoticeRow,
  evidence: ReservationNoteEvidence
): AdministrationReservationRestorationNote | null => {
  if (
    isConfirmedOnlyInDotypos(row, evidence.booking) &&
    !latePaymentRecovering.holds(row) &&
    !latePaymentNeedsReview.holds(row)
  ) {
    return "confirmed_in_dotypos";
  }
  return restorationUnfinished.holds(row) &&
    getReservationStatusNote(row, evidence) === null
    ? "restoration_unfinished"
    : null;
};
