import type { CustomerPaymentRetryRefusedReason } from "@deskohub/workspace-customer-api";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";

const refusalMessage = {
  paid: m.reservationPaymentRetryPaid,
  payment_in_progress: m.reservationPaymentRetryInProgress,
  late_payment: m.reservationPaymentRetryLatePayment,
  superseded: m.reservationPaymentRetrySuperseded,
  reservation_cancelled: m.reservationPaymentRetryCancelled,
  reservation_ended: m.reservationPaymentRetryEnded,
  details_unavailable: m.reservationPaymentRetryUnavailable,
  needs_review: m.reservationPaymentRetryUnavailable,
  spot_unavailable: m.reservationPaymentRetrySpotUnavailable,
  payment_settling: m.reservationPaymentRetrySettling,
};

/** Why the order's payment can't be tried again in place, as one notice. */
export const paymentRetryRefusalMessage = (
  reason: CustomerPaymentRetryRefusedReason,
  locale: AppLocale
) => refusalMessage[reason]({}, { locale });
