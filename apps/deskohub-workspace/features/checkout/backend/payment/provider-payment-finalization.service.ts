import {
  ProviderPaymentFinalizationService as Finalization,
  type IProviderPaymentFinalizationService,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { BackendService } from "@/shared/backend/backend-service";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { liveOrderPaymentHandlers } from "./order-payment-handlers.service";
import { PaymentProvidersLive } from "./payment-providers";

export {
  type IProviderPaymentFinalizationService,
  ProviderPaymentDeferral,
  type ProviderPaymentFinalizationResult,
  providerPaymentFinalizationLogFields,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";

/** The backend's finalization service with Vercel's provider and fulfillment wiring. */
export class ProviderPaymentFinalizationService extends BackendService<
  Finalization,
  IProviderPaymentFinalizationService
>()("ProviderPaymentFinalizationService") {
  static Default = Finalization.Default;

  static Live = this.Default.pipe(
    Layer.provide(PaymentAttemptRepository.Default),
    Layer.provide(liveOrderPaymentHandlers),
    Layer.provide(CheckoutAnalytics.Live),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(PaymentProvidersLive)
  );
}
