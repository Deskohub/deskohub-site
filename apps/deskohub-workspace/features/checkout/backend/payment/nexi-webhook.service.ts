import { NexiWebhookService } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-webhook.service";
import { Layer } from "effect";
import { PaymentProvidersLive } from "./payment-providers";
import { paymentWebhookDependencies } from "./payment-webhook-dependencies";

export {
  type INexiWebhookService,
  NexiWebhookProcessingError,
  NexiWebhookService,
  nexiWebhookResultLogFields,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-webhook.service";

/** Processes Nexi notifications locally, with every order kind's handler. */
export const nexiWebhookServiceLive = NexiWebhookService.Default.pipe(
  Layer.provide(paymentWebhookDependencies),
  Layer.provide(PaymentProvidersLive)
);
