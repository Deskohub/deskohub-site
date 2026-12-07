import { getNexiRequestWorstCaseDuration } from "@deskohub/nexi";
import { Config, Duration, Effect, Layer } from "effect";
import { getNexiRequestTimeoutMilliseconds } from "../features/checkout/backend/payment/nexi-request-timeout";
import { getProviderRuntime } from "../features/checkout/checkout-payment-runtime";

/**
 * The payment providers a worker reads attempts through. Production reads
 * Nexi only; a preview or sandbox also reads attempts the mock provider took.
 * Nexi config is read on each provider call, so building this layer needs no
 * `NEXI_*` variables.
 */
export const WorkerPaymentProviders = Layer.unwrap(
  Effect.map(getProviderRuntime("fallback"), ({ providers }) => providers)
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
