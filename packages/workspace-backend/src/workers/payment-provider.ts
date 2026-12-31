import { getNexiRequestWorstCaseDuration } from "@deskohub/nexi";
import { Config, Duration, Effect, Layer, Option } from "effect";
import { getNexiRequestTimeoutMilliseconds } from "../features/checkout/backend/payment/nexi-request-timeout";
import { hostPaymentProvider } from "../features/checkout/checkout-payment-lookup";
import { getProviderRuntime } from "../features/checkout/checkout-payment-runtime";
import { PreviewExternalProviders } from "../shared/preview-external-providers";

/**
 * Workers and administration read stored attempts through these providers.
 * Ordinary previews and sandboxes support both Nexi and mock attempts.
 * An installed API uses only its verified provider, as it does at checkout.
 */
export const WorkerPaymentProviders = Layer.unwrap(
  Effect.gen(function* () {
    const preview = yield* Effect.serviceOption(PreviewExternalProviders);
    const runtime = yield* Option.isSome(preview)
      ? getProviderRuntime(hostPaymentProvider)
      : getProviderRuntime("fallback");
    return runtime.providers;
  })
);

/**
 * The longest one Nexi lookup of this deployment stage can take when every
 * retry times out.
 */
export const workerPaymentLookupWorstCaseDuration = Config.String(
  "WORKSPACE_DEPLOYMENT_STAGE"
).pipe(
  Config.withDefault(""),
  Effect.map((stage) =>
    getNexiRequestWorstCaseDuration(
      Duration.millis(getNexiRequestTimeoutMilliseconds(stage))
    )
  )
);
