import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { WorkspaceNexiLayer } from "../../../../shared/backend/config/nexi.config";
import { CheckoutError } from "../checkout/checkout-error";
import { makeMockPaymentProvider } from "./mock-payment-provider";
import { nexiCurrencyOverride } from "./nexi-currency";
import { makeNexiPaymentProvider } from "./nexi-payment-provider";
import {
  type PaymentProviderAdapter,
  PaymentProviderError,
  PaymentProviders,
} from "./payment-provider";
import {
  paymentProviderSettings,
  selectCheckoutPaymentProvider,
  testPaymentsAllowed,
} from "./payment-provider-selection";

const makeConfiguredNexiPaymentProvider = Effect.flatMap(
  nexiCurrencyOverride,
  makeNexiPaymentProvider
);

const isMockPaymentPreview = Effect.map(
  paymentProviderSettings,
  ({ mockPreview }) => mockPreview
);

/** Answers for a stored test payment where test payments are off. */
export const unavailableMockProvider: PaymentProviderAdapter = {
  unconfirmedSessionFailureCode: "mock_payment_session_unconfirmed",
  prepareSession: () =>
    Effect.fail(
      new CheckoutError({
        code: "checkout_failed",
        message: "Test payment sessions are unavailable.",
      })
    ),
  lookup: () =>
    Effect.fail(
      new PaymentProviderError({ message: "Test payments are unavailable." })
    ),
  verify: () =>
    Effect.fail(
      new PaymentProviderError({ message: "Test payments are unavailable." })
    ),
};

/**
 * The test payment adapter where this stage allows test payments, else none.
 * Backend calls get the adapter only from here, so production has no way to
 * one.
 */
export const testPaymentProvider = Effect.flatMap(
  testPaymentsAllowed,
  (allowed) =>
    allowed
      ? makeMockPaymentProvider(Effect.succeed(true))
      : Effect.succeed(undefined)
);

const NexiPaymentProviders = Layer.effect(
  PaymentProviders,
  Effect.map(makeConfiguredNexiPaymentProvider, (nexi) =>
    PaymentProviders.of({
      activeProviders: ["nexi"],
      selectForCustomer: () => Effect.succeed("nexi"),
      forAttempt: (provider) =>
        provider === "nexi" ? nexi : unavailableMockProvider,
    })
  )
).pipe(Layer.provide(WorkspaceNexiLayer));

const PreviewPaymentProviders = Layer.effect(
  PaymentProviders,
  Effect.gen(function* () {
    const nexi = yield* makeConfiguredNexiPaymentProvider;
    const mock = yield* makeMockPaymentProvider(isMockPaymentPreview);
    const { mode } = yield* paymentProviderSettings;
    const adapters = { nexi, mock };

    return PaymentProviders.of({
      activeProviders: ["nexi", "mock"],
      forAttempt: (provider) => adapters[provider],
      selectForCustomer: (customer, retriedAttempt) =>
        Effect.succeed(
          selectCheckoutPaymentProvider(mode, customer, retriedAttempt)
        ),
    });
  })
).pipe(
  Layer.provide(Layer.mergeAll(WorkspaceNexiLayer, WorkspaceDatabase.Default))
);

/**
 * The deployment's payment providers: Nexi, plus the mock provider where the
 * environment enables test payments. Reads its settings when built.
 */
export const PaymentProvidersLive = Layer.unwrap(
  Effect.map(paymentProviderSettings, ({ mockEnabled }) =>
    mockEnabled ? PreviewPaymentProviders : NexiPaymentProviders
  )
);
