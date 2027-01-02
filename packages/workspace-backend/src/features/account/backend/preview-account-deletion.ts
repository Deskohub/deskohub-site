import { ExternalAPIError, NexiService } from "@deskohub/nexi";
import { Effect, Layer } from "effect";
import type { Configuration } from "../../../shared/env/inherited-configuration";
import { onPreviewCustomerApi } from "../../../shared/preview-external-providers";
import { paymentHostConfiguration } from "../../checkout/checkout-payment-lookup";

export type AccountDeletionHost =
  | { readonly kind: "ordinary" }
  | { readonly kind: "installed"; readonly configuration: Configuration };

/**
 * Validates the host before account deletion builds providers or touches the
 * database. Unmarked hosts keep ordinary container providers; marked preview
 * installations must prove both their mock payment API and customer API
 * bindings under explicit host configuration without ambient fallback.
 */
export const verifyAccountDeletionHost = Effect.gen(function* () {
  const configuration = yield* paymentHostConfiguration;
  if (configuration === undefined) {
    return { kind: "ordinary" } as const;
  }
  yield* onPreviewCustomerApi(Effect.void);
  return { kind: "installed", configuration } as const;
});

const unavailableExternalPayment = (operation: string) =>
  Effect.fail(
    new ExternalAPIError({
      service: "Nexi",
      operation,
      reason: "preview_payment_provider_unavailable",
      message: "External Nexi payments are unavailable on this preview.",
    })
  );

/**
 * Strictly unavailable external payment boundary for an installed mock API
 * preview. Never reads Nexi configuration or opens a client; any saved-card
 * or renewal state that requires Nexi settlement or deactivation fails
 * retryably as `SavedCardError({ code: "unavailable" })`.
 */
export const PreviewUnavailableNexi: Layer.Layer<NexiService> = Layer.succeed(
  NexiService,
  {
    createHostedPaymentPage: () =>
      unavailableExternalPayment("createHostedPaymentPage"),
    createMerchantInitiatedPayment: () =>
      unavailableExternalPayment("createMerchantInitiatedPayment"),
    deactivateContract: () => unavailableExternalPayment("deactivateContract"),
    getOperation: () => unavailableExternalPayment("getOperation"),
    getOrder: () => unavailableExternalPayment("getOrder"),
    listCustomerContracts: () =>
      unavailableExternalPayment("listCustomerContracts"),
    listOperations: () => unavailableExternalPayment("listOperations"),
    listOrders: () => unavailableExternalPayment("listOrders"),
    verifyPaymentOutcome: () =>
      unavailableExternalPayment("verifyPaymentOutcome"),
  } satisfies NexiService["Service"]
);
