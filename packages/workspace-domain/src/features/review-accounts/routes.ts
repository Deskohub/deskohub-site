import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "../reservation/persistence-contracts";

/** Where a review account's Pay link leads instead of the payment page. */
const reviewPaymentDisabledPath = "/reservation/payment-disabled";

export const getReviewPaymentDisabledPath = (
  locale: Locale,
  orderId: WorkspaceReservationId
) => `/${locale}${reviewPaymentDisabledPath}/${encodeURIComponent(orderId)}`;
