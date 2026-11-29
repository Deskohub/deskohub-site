import { PaymentRetryProviderCheck as ProviderCheck } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-retry-provider-check";
import { Layer } from "effect";
import { PaymentProvidersLive } from "../payment/payment-providers";

export type { PaymentRetryProviderState } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-retry-provider-check";

export class PaymentRetryProviderCheck extends ProviderCheck {
  static Live = this.Default.pipe(Layer.provide(PaymentProvidersLive));
}
