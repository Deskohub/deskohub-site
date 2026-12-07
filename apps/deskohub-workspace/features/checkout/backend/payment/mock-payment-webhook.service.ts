import {
  MockPaymentWebhookError,
  MockPaymentWebhookService,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-webhook.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { paymentProviderSettings } from "./payment-provider-selection";
import { PaymentProvidersLive } from "./payment-providers";
import { paymentWebhookDependencies } from "./payment-webhook-dependencies";

export { MockPaymentWebhookError, MockPaymentWebhookService };

export const mockPaymentWebhookServiceLive = MockPaymentWebhookService.layer(
  Effect.map(paymentProviderSettings, ({ mockPreview }) => mockPreview)
).pipe(
  Layer.provide(paymentWebhookDependencies),
  Layer.provide(PaymentProvidersLive),
  Layer.provide(WorkspaceDatabase.Default)
);
