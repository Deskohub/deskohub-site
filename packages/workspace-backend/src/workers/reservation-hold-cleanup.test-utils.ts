import { Layer } from "effect";
import { CheckoutAnalyticsOverServices } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { paymentRecords } from "../features/checkout/checkout-payment-runtime";
import { previewPaymentFinalizationCore } from "./preview-payment-finalization";
import { reservationHoldCleanupCore } from "./reservation-hold-cleanup";

// Exercise each half of the worker independently. Keep repositories and
// analytics local to the test host even when hosts share a memo map.
const workerServices = Layer.merge(
  paymentRecords,
  CheckoutAnalyticsOverServices
);

export const ReservationHoldCleanupOverServices = Layer.fresh(
  reservationHoldCleanupCore.pipe(Layer.provide(workerServices))
);

export const PreviewPaymentFinalization = Layer.fresh(
  previewPaymentFinalizationCore.pipe(Layer.provide(workerServices))
);
