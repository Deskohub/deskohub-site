import { NexiRuntimeConfig, NexiService } from "@deskohub/nexi";
import { Config, Duration, Effect, Layer, Option, Redacted } from "effect";
import { configurationSourceError } from "../../shared/env/inherited-configuration";
import { previewCheckoutPaymentProvider } from "../../shared/preview-external-providers";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import { makeNexiPaymentProvider } from "./backend/payment/nexi-payment-provider";
import { getNexiRequestTimeoutMilliseconds } from "./backend/payment/nexi-request-timeout";
import {
  type PaymentProvider,
  type PaymentProviderAdapter,
  PaymentProviderError,
  type PaymentProviderMode,
} from "./backend/payment/payment-provider";
import { isTestPaymentStage } from "./backend/payment/payment-provider-environment";
import { isPaymentProviderMode } from "./backend/payment/payment-provider-selection";
import { testPaymentProvider } from "./backend/payment/payment-providers";

/** A step without a provider field uses its host. No request can send this symbol. */
export const hostPaymentProvider = Symbol("host payment provider");
export type CheckoutPaymentSource =
  | PaymentProviderMode
  | typeof hostPaymentProvider;

/** An explicit request must match an installed preview's own provider. */
export const checkoutPaymentSelection = Effect.fnUntraced(function* (
  requested: CheckoutPaymentSource
) {
  if (requested !== hostPaymentProvider && !isPaymentProviderMode(requested)) {
    return yield* Effect.fail(
      configurationSourceError("The requested payment mode is unavailable.")
    );
  }
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  const installed = yield* previewCheckoutPaymentProvider;
  if (Option.isSome(installed)) {
    if (
      stage !== "preview" ||
      (requested !== hostPaymentProvider && requested !== installed.value)
    ) {
      return yield* Effect.fail(
        configurationSourceError(
          "The requested payment mode is unavailable on this preview."
        )
      );
    }
    return { stage, mode: installed.value, installed: true } as const;
  }
  const mode =
    isTestPaymentStage(stage) && requested !== hostPaymentProvider
      ? requested
      : "nexi";
  return { stage, mode, installed: false } as const;
});

/**
 * Only an ordinary host may use process settings. An installation must prove
 * its API and mock payment binding before session lookup or order access.
 */
export const paymentHostConfiguration = Effect.gen(function* () {
  const configuration = previewHostConfiguration(
    yield* Effect.context<never>()
  );
  if (configuration === undefined) return undefined;
  const selection = yield* checkoutPaymentSelection(hostPaymentProvider).pipe(
    Effect.provide(configuration)
  );
  if (!selection.installed) {
    return yield* Effect.fail(
      configurationSourceError(
        "Preview external providers are disabled for this runtime."
      )
    );
  }
  return configuration;
});

export const onPaymentHost = <A, E, R>(
  run: (host: "ordinary" | "installed") => Effect.Effect<A, E, R>
) =>
  Effect.flatMap(paymentHostConfiguration, (configuration) =>
    configuration === undefined
      ? run("ordinary")
      : run("installed").pipe(Effect.provide(configuration))
  );

/** A verified installation must still pass the ordinary test-payment gate. */
export const installedMockPaymentProvider = Effect.flatMap(
  testPaymentProvider,
  (mock) =>
    mock
      ? Effect.succeed(mock)
      : Effect.fail(
          configurationSourceError(
            "Test payments are unavailable on this preview."
          )
        )
);

export const checkoutNexiService = (timeout: number) =>
  NexiService.Live.pipe(
    Layer.provide(
      Layer.effect(
        NexiRuntimeConfig,
        Effect.gen(function* () {
          const baseUrl = yield* Config.String("NEXI_API_ORIGIN");
          const apiKey = yield* Config.Redacted("NEXI_API_KEY");
          return {
            baseUrl,
            apiKey: Redacted.value(apiKey),
            apiTimeout: timeout,
          };
        })
      )
    )
  );

export const checkoutProviderLookup = Effect.fnUntraced(function* (
  mockPayments: boolean
) {
  const { stage, mode, installed } =
    yield* checkoutPaymentSelection(hostPaymentProvider);
  const timeout = getNexiRequestTimeoutMilliseconds(stage);
  if (installed) {
    const mock = yield* installedMockPaymentProvider;
    return {
      stage,
      installed: true as const,
      timeout: Duration.millis(timeout),
      lookup: (
        provider: PaymentProvider
      ): PaymentProviderAdapter["lookup"] | undefined =>
        provider === mode ? mock.lookup : undefined,
    };
  }
  const nexi = checkoutNexiService(timeout);
  // Only a Nexi attempt needs Nexi's runtime settings. Mock and already
  // closed orders do not consult that provider.
  const lookupNexi: PaymentProviderAdapter["lookup"] = (reference) =>
    makeNexiPaymentProvider(undefined).pipe(
      Effect.flatMap((provider) => provider.lookup(reference)),
      Effect.provide(nexi),
      Effect.mapError(
        (cause) =>
          new PaymentProviderError({
            message: "Nexi order lookup unavailable.",
            cause,
          })
      )
    );
  const mock = mockPayments ? yield* testPaymentProvider : undefined;
  return {
    stage,
    installed: false as const,
    timeout: Duration.millis(timeout),
    lookup: (
      provider: PaymentProvider
    ): PaymentProviderAdapter["lookup"] | undefined =>
      provider === "mock" ? mock?.lookup : lookupNexi,
  };
});
