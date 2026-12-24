import type { DotyposReservation } from "@deskohub/dotypos";
import type { WorkspaceReservationRow } from "@deskohub/workspace-backend/db/schema";
import {
  type AdministrationLifecycleCondition,
  type AdministrationReservationRestorationNote,
  type AdministrationReservationStatusCode,
  type AdministrationReservationStatusNote,
  lifecycleConditionLabels,
  reservationRestorationNoteLabels,
  reservationStatusLabels,
  reservationStatusNoteLabels,
} from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import {
  allOf,
  anyOf,
  cancelled,
  deliveryFailed,
  finished,
  fulfillmentIs,
  heldPaymentNeedsReview,
  holdExpired,
  latePaymentNeedsReview,
  latePaymentRecovering,
  latePaymentRefunded,
  latePaymentRefundOwed,
  pastPayment,
  paymentAbandoned,
  paymentIs,
  providerMoneyUnsettled,
  type ReservationFact,
  type ReservationStatusInput,
  reservationIs,
  restorationUnfinished,
  withdrawalFailing,
  withdrawn,
} from "./reservation-status-facts";

/**
 * Whether an administrator may restore a cancelled reservation: a paid,
 * confirmed reservation whose cancellation finished cleanly, that Dotypos
 * still knows, and whose checkout session has no active reservation since.
 * Unpaid, expired and superseded holds and unfinished cancellations stay
 * cancelled. The restore re-checks this under lock.
 */
export const canRestoreReservation = (
  reservation: Pick<
    WorkspaceReservationRow,
    | "cancellationCause"
    | "dotyposReservationId"
    | "failureCode"
    | "paymentState"
    | "reservationCancelledAt"
    | "reservationConfirmedAt"
    | "reservationHoldExpiredAt"
    | "reservationState"
  >,
  checkoutSession: {
    /** Another reservation of the same checkout session isn't cancelled. */
    readonly hasActiveSuccessor: boolean;
  }
) =>
  reservation.reservationState === "cancelled" &&
  // An operator cancelled it; reservations cancelled before causes were
  // recorded have none, and a paid confirmed one could only be an operator's.
  (reservation.cancellationCause ?? "operator") === "operator" &&
  reservation.paymentState === "paid" &&
  reservation.reservationConfirmedAt !== null &&
  reservation.reservationCancelledAt !== null &&
  reservation.reservationHoldExpiredAt === null &&
  reservation.failureCode === null &&
  Boolean(reservation.dotyposReservationId?.trim()) &&
  !checkoutSession.hasActiveSuccessor;

/**
 * How far a reservation got. Every reservation is in exactly one, which is the
 * list filter and campaign audience status that finds it.
 */
export type ReservationProgress = "in_progress" | "complete" | "cancelled";

/** The group a status shows: its progress, or that staff have to look. */
export type AdministrationStatusGroup = ReservationProgress | "attention";

export type AdministrationReservationStatus = {
  readonly group: AdministrationStatusGroup;
  readonly code: AdministrationReservationStatusCode;
  readonly label: string;
};

/** The list fields for a status note, with the English label the API shows. */
export const getAdministrationReservationStatusNoteFields = (
  note: AdministrationReservationStatusNote | null,
  restorationNote: AdministrationReservationRestorationNote | null = null
) => ({
  statusNote: restorationNote
    ? reservationRestorationNoteLabels[restorationNote]
    : note && reservationStatusNoteLabels[note],
  statusNoteCode: note,
  ...(restorationNote && { restorationNoteCode: restorationNote }),
});

export type AdministrationLifecycleStage =
  | "started"
  | "held"
  | "paid"
  | "complete"
  | "hold_expired"
  | "cancelling"
  | "cancellation_failed"
  | "cancelled";

const getLifecycleCondition = (condition: AdministrationLifecycleCondition) =>
  ({ condition, label: lifecycleConditionLabels[condition] }) as const;

export type AdministrationReservationLifecycle = {
  readonly currentStage: AdministrationLifecycleStage;
  readonly condition: AdministrationLifecycleCondition;
  readonly label: string;
  readonly reachedStages: readonly AdministrationLifecycleStage[];
  readonly tone: "attention" | "neutral" | "positive";
};

/** The first rule that applies, in order, decides. */
const findRule = <Rule extends { readonly when: ReservationFact }>(
  rules: readonly Rule[],
  reservation: ReservationStatusInput
) => rules.find((rule) => rule.when.holds(reservation));

/** `reservation-status-condition.ts` reads the same rules in SQL. */
export const progressRules: readonly {
  readonly when: ReservationFact;
  readonly progress: ReservationProgress;
}[] = [
  { when: anyOf(withdrawn, cancelled), progress: "cancelled" },
  {
    when: reservationIs("cancelling", "cancellation_failed"),
    progress: "in_progress",
  },
  { when: finished, progress: "complete" },
  { when: holdExpired, progress: "cancelled" },
];

export const defaultProgress = "in_progress" satisfies ReservationProgress;

export const getReservationProgress = (
  reservation: ReservationStatusInput
): ReservationProgress =>
  findRule(progressRules, reservation)?.progress ?? defaultProgress;

type ReservationStatusRule = {
  readonly when: ReservationFact;
  readonly code: AdministrationReservationStatusCode;
  /** Staff have to look, so the needs-attention queue holds it too. */
  readonly attention?: true;
};

/**
 * Every status staff see, most urgent first. The badge, the needs-attention
 * filter and alert, and the status sort all read this table.
 */
export const statusRules: readonly ReservationStatusRule[] = [
  {
    when: latePaymentRecovering,
    code: "recovering_payment",
    attention: true,
  },
  { when: latePaymentNeedsReview, code: "recovery_review", attention: true },
  { when: latePaymentRefundOwed, code: "refund_required", attention: true },
  // Withdrawing cancels the booking, and the customer or staff were not told,
  // or the booking not cancelled yet.
  { when: withdrawalFailing, code: "cancellation_issue", attention: true },
  // The status note says that a payment needs review.
  { when: providerMoneyUnsettled, code: "recovery_review", attention: true },
  // An extra payment refunded on an older attempt leaves the booking as it is.
  { when: allOf(cancelled, latePaymentRefunded), code: "refunded" },
  { when: withdrawn, code: "withdrawn" },
  {
    when: reservationIs("cancellation_failed"),
    code: "cancellation_issue",
    attention: true,
  },
  { when: allOf(cancelled, paymentAbandoned), code: "abandoned" },
  { when: cancelled, code: "cancelled" },
  // The customer still counts on the cancellation, or misses the invoice.
  {
    when: anyOf(deliveryFailed, restorationUnfinished),
    code: "confirmation_issue",
    attention: true,
  },
  { when: reservationIs("cancelling"), code: "cancelling" },
  { when: allOf(finished, fulfillmentIs("fulfilled")), code: "complete" },
  { when: finished, code: "delivering_confirmation" },
  { when: holdExpired, code: "expired" },
  {
    when: fulfillmentIs("awaiting_delivery"),
    code: "delivering_confirmation",
  },
  { when: pastPayment, code: "confirming" },
  // The status note says what to review.
  { when: heldPaymentNeedsReview, code: "payment_pending", attention: true },
  { when: paymentIs("pending"), code: "payment_pending" },
  {
    when: allOf(reservationIs("held"), paymentIs("failed")),
    code: "payment_failed",
  },
  {
    when: allOf(reservationIs("held"), paymentIs("expired")),
    code: "payment_expired",
  },
  { when: reservationIs("held"), code: "awaiting_payment" },
];

/** A draft, or a hold still being made. */
export const defaultStatusCode =
  "starting" satisfies AdministrationReservationStatusCode;

export const getAdministrationReservationStatus = (
  reservation: ReservationStatusInput
): AdministrationReservationStatus => {
  const rule = findRule(statusRules, reservation);
  const code = rule?.code ?? defaultStatusCode;
  return {
    group: rule?.attention ? "attention" : getReservationProgress(reservation),
    code,
    label: reservationStatusLabels[code],
  };
};

/**
 * Whether the reservation counts as completed. One whose new access details
 * failed needs attention, and is still completed.
 */
export const isCompletedReservation = (reservation: ReservationStatusInput) =>
  getReservationProgress(reservation) === "complete";

const getLifecycle = (
  currentStage: AdministrationLifecycleStage,
  condition: AdministrationLifecycleCondition,
  reachedStages: readonly AdministrationLifecycleStage[],
  tone: AdministrationReservationLifecycle["tone"]
): AdministrationReservationLifecycle => ({
  currentStage,
  ...getLifecycleCondition(condition),
  reachedStages,
  tone,
});

/** What a held reservation waits for, by the state of its latest payment. */
const heldPaymentConditions = {
  cancelled: "awaiting_another_payment",
  expired: "payment_expired",
  failed: "payment_failed",
  not_started: "awaiting_payment",
  paid: "payment_received",
  pending: "awaiting_payment",
} as const satisfies Record<
  ReservationStatusInput["paymentState"],
  AdministrationLifecycleCondition
>;

const getHeldLifecycle = (input: ReservationStatusInput) =>
  getLifecycle(
    "held",
    heldPaymentConditions[input.paymentState],
    ["started", "held"],
    input.paymentState === "failed" || input.paymentState === "expired"
      ? "attention"
      : "neutral"
  );

type ReservationLifecycleInput = ReservationStatusInput & {
  readonly dotyposStatus?: DotyposReservation["status"];
};

type ReservationLifecycleRule = {
  readonly when: {
    readonly holds: (input: ReservationLifecycleInput) => boolean;
  };
  readonly result: (
    input: ReservationLifecycleInput
  ) => AdministrationReservationLifecycle;
};

const lifecycleRules: readonly ReservationLifecycleRule[] = [
  {
    when: latePaymentRecovering,
    result: (input) =>
      getLifecycle(
        cancelled.holds(input) ? "cancelled" : "held",
        "late_payment_recovery_in_progress",
        ["started", "held"],
        "attention"
      ),
  },
  {
    when: latePaymentNeedsReview,
    result: () =>
      getLifecycle(
        "cancelled",
        "late_payment_recovery_review",
        ["started", "held", "cancelled"],
        "attention"
      ),
  },
  {
    when: allOf(cancelled, latePaymentRefunded),
    result: () =>
      getLifecycle(
        "cancelled",
        "late_payment_refunded",
        ["started", "held", "cancelled"],
        "neutral"
      ),
  },
  {
    when: allOf(cancelled, latePaymentRefundOwed),
    result: () =>
      getLifecycle(
        "cancelled",
        "late_payment_refund_required",
        ["started", "held", "cancelled"],
        "attention"
      ),
  },
  {
    when: reservationIs("cancellation_failed"),
    result: () =>
      getLifecycle(
        "cancellation_failed",
        "cancellation_needs_attention",
        ["started", "held", "cancellation_failed"],
        "attention"
      ),
  },
  {
    when: allOf(cancelled, paymentAbandoned),
    result: () =>
      getLifecycle(
        "cancelled",
        "payment_abandoned",
        ["started", "held", "cancelled"],
        "neutral"
      ),
  },
  {
    when: cancelled,
    result: () =>
      getLifecycle(
        "cancelled",
        "reservation_cancelled",
        ["started", "held", "cancelled"],
        "neutral"
      ),
  },
  {
    when: deliveryFailed,
    result: (input) =>
      getLifecycle(
        finished.holds(input) ? "complete" : "paid",
        "confirmation_issue",
        finished.holds(input)
          ? ["started", "held", "paid", "complete"]
          : ["started", "held", "paid"],
        "attention"
      ),
  },
  {
    // Read live from Dotypos, so no stored filter can follow it.
    when: { holds: (input) => input.dotyposStatus === "CANCELLED" },
    result: () =>
      getLifecycle(
        "cancelled",
        "cancelled_in_dotypos",
        ["started", "held", "cancelled"],
        "attention"
      ),
  },
  {
    when: reservationIs("cancelling"),
    result: () =>
      getLifecycle(
        "cancelling",
        "cancelling",
        ["started", "held", "cancelling"],
        "neutral"
      ),
  },
  {
    when: allOf(finished, fulfillmentIs("fulfilled")),
    result: () =>
      getLifecycle(
        "complete",
        "access_delivered",
        ["started", "held", "paid", "complete"],
        "positive"
      ),
  },
  {
    when: finished,
    result: () =>
      getLifecycle(
        "complete",
        "being_confirmed",
        ["started", "held", "paid", "complete"],
        "neutral"
      ),
  },
  {
    when: holdExpired,
    result: () =>
      getLifecycle(
        "hold_expired",
        "waiting_for_cleanup",
        ["started", "hold_expired"],
        "neutral"
      ),
  },
  {
    when: pastPayment,
    result: () =>
      getLifecycle(
        "paid",
        "being_confirmed",
        ["started", "held", "paid"],
        "neutral"
      ),
  },
  {
    when: heldPaymentNeedsReview,
    result: () =>
      getLifecycle(
        "held",
        "payment_needs_review",
        ["started", "held"],
        "attention"
      ),
  },
  { when: reservationIs("held"), result: getHeldLifecycle },
];

export const getAdministrationReservationLifecycle = (
  input: ReservationLifecycleInput
): AdministrationReservationLifecycle =>
  lifecycleRules.find((rule) => rule.when.holds(input))?.result(input) ??
  getLifecycle("started", "creating_hold", ["started"], "neutral");
