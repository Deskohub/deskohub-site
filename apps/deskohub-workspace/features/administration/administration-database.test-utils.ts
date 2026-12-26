import type { ReservationRecordFacts } from "@deskohub/workspace-backend/features/administration/reservation-status-facts";
import type { WorkspaceReservationRow } from "@/db/schema";

const noRecordFacts = {
  accessUpdateFailed: false,
  withdrawn: false,
  withdrawalFailing: false,
  refundOwed: false,
  latePaymentRecovering: false,
  latePaymentNeedsReview: false,
  latePaymentRefundOwed: false,
  latePaymentRefunded: false,
  restorationEmailOwed: false,
  restorationInvoiceOwed: false,
  providerMoneyUnsettled: false,
} satisfies Record<keyof ReservationRecordFacts, false>;

export const reservationSummaryRowValues = (row: WorkspaceReservationRow) =>
  [
    row.id,
    row.passId,
    row.activePaymentAttemptId,
    row.dotyposCustomerId,
    row.dotyposReservationId,
    row.reservationState,
    row.paymentState,
    row.fulfillmentState,
    row.reservationDetails,
    row.reservationPurpose,
    row.reservationCreatedAt?.toString() ?? null,
    row.reservationConfirmedAt?.toString() ?? null,
    row.reservationCancelledAt?.toString() ?? null,
    row.cancellationCause,
    row.reservationHoldExpiredAt?.toString() ?? null,
    row.paidAt?.toString() ?? null,
    row.fulfilledAt?.toString() ?? null,
    row.fulfillmentFailedAt?.toString() ?? null,
    row.failureCode,
    row.holdOutcome,
    row.createdAt.toString(),
    row.updatedAt.toString(),
    ...Object.values(noRecordFacts),
  ] as const;

export const reservationDetailRowValues = (row: WorkspaceReservationRow) =>
  [
    ...reservationSummaryRowValues(row),
    row.authorAccountId ?? null,
    row.dotyposCancellationSeenAt?.toString() ?? null,
    row.cancellationEmailSentAt?.toString() ?? null,
    row.checkoutSessionKey,
  ] as const;
