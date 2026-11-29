import "@/shared/polyfills/temporal";

import { PaymentPageProviderStatus } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-page-provider-status";
import { Layer } from "effect";
import {
  PaymentProvidersLive,
  paymentVerificationRequestTimeout,
} from "../payment/payment-providers";

export type { PaymentPageProviderObservation } from "@deskohub/workspace-domain/features/checkout/payment-page-provider-observation";
export { PaymentPageProviderStatus };

export const paymentPageProviderStatus =
  PaymentPageProviderStatus.withVerificationTimeout(
    paymentVerificationRequestTimeout
  );

export const livePaymentPageProviderStatus = paymentPageProviderStatus.pipe(
  Layer.provide(PaymentProvidersLive)
);
