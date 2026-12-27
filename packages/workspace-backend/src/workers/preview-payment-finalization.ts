import { Config, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../db/database.service";
import { CheckoutAnalyticsOverServices } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { CheckoutError } from "../features/checkout/backend/checkout/checkout-error";
import { PaidFulfillmentQueueService } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { LatePaymentRecoveryQueueService } from "../features/checkout/backend/payment/late-payment-recovery-queue.service";
import {
  type PaymentProviderAdapter,
  PaymentProviders,
} from "../features/checkout/backend/payment/payment-provider";
import { ProviderPaymentFinalizationService } from "../features/checkout/backend/payment/provider-payment-finalization.service";
import { installedMockPaymentProvider } from "../features/checkout/checkout-payment-lookup";
import {
  orderPaymentHandlers,
  paymentRecords,
  unavailablePreviewNexi,
} from "../features/checkout/checkout-payment-runtime";
import type { ServerAnalytics } from "../shared/backend/analytics/server-analytics.service";
import type { QueuePublisher } from "../shared/backend/queue/queue-publisher";
import { configurationSourceError } from "../shared/env/inherited-configuration";
import {
  type PreviewExternalProviders,
  previewPaymentFinalizationProvider,
} from "../shared/preview-external-providers";

const refuseWorkerCheckout = () =>
  Effect.fail(
    new CheckoutError({
      code: "checkout_failed",
      message:
        "Worker payment finalization cannot create checkout payment sessions.",
    })
  );

const workerPaymentFinalizationProviders = Effect.gen(function* () {
  yield* previewPaymentFinalizationProvider;
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  if (stage !== "preview") {
    return yield* Effect.fail(
      configurationSourceError(
        "Worker payment finalization is only available on preview."
      )
    );
  }
  const mock = yield* installedMockPaymentProvider;
  const verificationOnlyMock: PaymentProviderAdapter = {
    unconfirmedSessionFailureCode: mock.unconfirmedSessionFailureCode,
    prepareSession: refuseWorkerCheckout,
    lookup: mock.lookup,
    verify: mock.verify,
  };
  return PaymentProviders.of({
    activeProviders: ["mock"],
    selectForCustomer: refuseWorkerCheckout,
    forAttempt: (provider) =>
      provider === "mock" ? verificationOnlyMock : unavailablePreviewNexi,
  });
});

/**
 * Verification-only mock payment providers for an installed `tasks-worker`.
 * Requires a verified `PreviewExternalProviders` opt-in
 * (`paymentFinalization: "mock"`) bound to the active preview runtime,
 * refuses checkout selection and session creation, and leaves Nexi unavailable
 * with no ambient fallback.
 */
export const PreviewPaymentFinalizationProviders: Layer.Layer<
  PaymentProviders,
  Config.ConfigError,
  PreviewExternalProviders | WorkspaceDatabase
> = Layer.fresh(
  Layer.effect(PaymentProviders, workerPaymentFinalizationProviders)
);

const workerPaymentFollowUpQueues = Layer.merge(
  PaidFulfillmentQueueService.Default,
  LatePaymentRecoveryQueueService.Default
);

/**
 * Real `ProviderPaymentFinalizationService.Default` over shared reservation
 * order handlers (queued follow-ups) and verification-only preview mock
 * providers, sharing the caller's `paymentRecords` and `CheckoutAnalytics`.
 */
export const previewPaymentFinalizationCore =
  ProviderPaymentFinalizationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        orderPaymentHandlers({ fulfillReservation: "queued" }).pipe(
          Layer.provide(workerPaymentFollowUpQueues)
        ),
        PreviewPaymentFinalizationProviders
      )
    )
  );

/**
 * Real payment finalization for an installed preview `tasks-worker` over the
 * host's database, analytics, queue publisher and verified
 * `PreviewExternalProviders` (`paymentFinalization: "mock"`), isolated per
 * host even when two hosts share a layer memo map.
 */
export const PreviewPaymentFinalization: Layer.Layer<
  ProviderPaymentFinalizationService,
  Config.ConfigError,
  | PreviewExternalProviders
  | WorkspaceDatabase
  | ServerAnalytics
  | QueuePublisher
> = Layer.fresh(
  previewPaymentFinalizationCore.pipe(
    Layer.provide(Layer.merge(paymentRecords, CheckoutAnalyticsOverServices))
  )
);
