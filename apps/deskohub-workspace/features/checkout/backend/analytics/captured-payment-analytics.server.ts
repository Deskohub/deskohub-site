import "server-only";

import { paymentAnalyticsCapture } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";

/**
 * Captures the payment analytics a backend call recorded but could not send.
 * A capture failure is logged and never fails the caller.
 */
export const capturePaymentAnalytics = paymentAnalyticsCapture(
  CheckoutAnalytics.Live
);
