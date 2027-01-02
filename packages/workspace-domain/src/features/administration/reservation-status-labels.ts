// The administration API and `dhw` show these English labels; the Admin UI
// renders the code from its catalog.
export const reservationStatusLabels = {
  recovering_payment: "Recovering payment",
  recovery_review: "Recovery review",
  refunded: "Refunded",
  refund_required: "Refund required",
  cancellation_issue: "Cancellation issue",
  abandoned: "Abandoned",
  cancelled: "Cancelled",
  confirmation_issue: "Confirmation issue",
  cancelling: "Cancelling",
  complete: "Complete",
  expired: "Expired",
  delivering_confirmation: "Delivering confirmation",
  confirming: "Confirming",
  payment_pending: "Payment pending",
  payment_failed: "Payment failed",
  payment_expired: "Payment expired",
  awaiting_payment: "Awaiting payment",
  starting: "Starting",
  in_progress: "In progress",
  withdrawn: "Withdrawn by customer",
} as const;

export type AdministrationReservationStatusCode =
  keyof typeof reservationStatusLabels;

export const reservationStatusNoteLabels = {
  needs_refund: "Needs refund",
  recovery_in_progress: "Recovery in progress",
  recovery_review: "Recovery needs review",
  refunded: "Refunded",
  refund_required: "Refund required",
  payment_review: "Payment needs review",
  cancelled_in_dotypos: "Cancelled in Dotypos",
} as const;

/** Operator work that overrides the reservation's Deskohub status in lists. */
export type AdministrationReservationStatusNote =
  keyof typeof reservationStatusNoteLabels;

export const reservationRestorationNoteLabels = {
  confirmed_in_dotypos: "Confirmed in Dotypos",
  restoration_unfinished: "Restoration unfinished",
} as const;

/**
 * What a restore left unfinished. It travels apart from the status note,
 * because a website released before these codes rejects a status note code it
 * doesn't know, and with it the whole list or detail.
 */
export type AdministrationReservationRestorationNote =
  keyof typeof reservationRestorationNoteLabels;

/** The note staff read beside a reservation's status: a restoration note first. */
export const getAdministrationReservationNote = (reservation: {
  readonly restorationNoteCode?: AdministrationReservationRestorationNote;
  readonly statusNoteCode: AdministrationReservationStatusNote | null;
}) => reservation.restorationNoteCode ?? reservation.statusNoteCode;

export const lifecycleConditionLabels = {
  late_payment_recovery_in_progress: "Late payment recovery in progress",
  late_payment_recovery_review: "Late payment recovery needs review",
  late_payment_refunded: "Late payment refunded",
  late_payment_refund_required: "Late payment — refund required",
  cancellation_needs_attention: "Cancellation needs attention",
  payment_abandoned: "Payment abandoned; hold released",
  reservation_cancelled: "Reservation cancelled",
  confirmation_issue: "Confirmation issue",
  cancelled_in_dotypos: "Cancelled in Dotypos",
  cancelling: "Cancelling reservation",
  access_delivered: "Access delivered",
  // Nothing waits: the hold ended before a booking existed. Released `dhw`
  // and website versions know the condition by this name.
  waiting_for_cleanup: "Expired before it was booked",
  being_confirmed: "Being confirmed",
  payment_needs_review: "Payment needs review",
  awaiting_another_payment: "Awaiting another payment",
  payment_expired: "Payment expired",
  payment_failed: "Payment failed",
  awaiting_payment: "Awaiting payment",
  payment_received: "Payment received",
  creating_hold: "Creating hold",
} as const;

/** What the reservation is waiting for or went through at its current stage. */
export type AdministrationLifecycleCondition =
  keyof typeof lifecycleConditionLabels;
