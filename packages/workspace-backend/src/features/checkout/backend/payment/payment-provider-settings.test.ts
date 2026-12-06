import { expect, test } from "bun:test";
import { NetworkError, NexiService } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
  NEXI_HPP_REQUEST_NOT_SENT_FAILURE_CODE,
  NEXI_HPP_REQUEST_NOT_SENT_STATUS,
} from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { ConfigProvider, Effect, Layer } from "effect";
import { makeNexiPaymentProvider } from "./nexi-payment-provider";
import {
  checkoutPaymentProviderMode,
  paymentProviderSettings,
  selectCheckoutPaymentProvider,
} from "./payment-provider-selection";

const withEnvironment = <A, E>(
  effect: Effect.Effect<A, E>,
  environment: Record<string, string>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

const protectedPreview = {
  VERCEL_ENV: "preview",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass-secret",
};

test("defaults to Nexi without mock payments", async () => {
  expect(
    await withEnvironment(paymentProviderSettings, protectedPreview)
  ).toEqual({ mockPreview: true, mode: "nexi", mockEnabled: false });
});

test("enables a configured mock provider on a protected preview", async () => {
  const environment = {
    ...protectedPreview,
    WORKSPACE_PAYMENT_PROVIDER: "mock",
  };
  expect(await withEnvironment(paymentProviderSettings, environment)).toEqual({
    mockPreview: true,
    mode: "mock",
    mockEnabled: true,
  });
  expect(await withEnvironment(checkoutPaymentProviderMode, environment)).toBe(
    "mock"
  );
});

test.each([
  ["production", { ...protectedPreview, VERCEL_ENV: "production" }],
  ["an unprotected preview", { VERCEL_ENV: "preview" }],
  [
    "a host stage override",
    { ...protectedPreview, WORKSPACE_DEPLOYMENT_STAGE: "production" },
  ],
])("keeps Nexi on %s", async (_name, environment) => {
  const configured = { ...environment, WORKSPACE_PAYMENT_PROVIDER: "fallback" };
  expect(
    (await withEnvironment(paymentProviderSettings, configured)).mockEnabled
  ).toBe(false);
  expect(await withEnvironment(checkoutPaymentProviderMode, configured)).toBe(
    "nexi"
  );
});

test("a rejected Nexi connection only selects mock for a synthetic retry on a protected preview", async () => {
  const syntheticCustomer = {
    name: "Synthetic customer",
    email: testEmailAddress("delivered+provider-selection"),
  };
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* makeNexiPaymentProvider(undefined);
      const prepared = yield* adapter.prepareSession({
        amount: { value: 100, currency: "CZK", exponent: 2 },
        customer: syntheticCustomer,
        locale: "en-US",
        correlationId: "test-correlation",
        notificationUrl: "https://example.test/notify",
        resultUrl: "https://example.test/result",
        cancelUrl: "https://example.test/cancel",
      });
      return yield* Effect.flip(prepared.create);
    }).pipe(
      Effect.provide(
        Layer.mock(NexiService, {
          createHostedPaymentPage: () =>
            Effect.fail(
              new NetworkError({
                message: "connection refused",
                requestNotSent: true,
              })
            ),
        })
      )
    )
  );
  expect(error.creationRejection?.providerStatus).toBe(
    NEXI_HPP_REQUEST_NOT_SENT_STATUS
  );
  expect(error.creationRejection?.failureCode).toBe(
    NEXI_HPP_REQUEST_NOT_SENT_FAILURE_CODE
  );
  const retry = {
    id: paymentAttemptIdSchema.make("test-attempt"),
    provider: "nexi",
    state: "failed",
    failureCode: NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
  } as const;
  const environment = {
    ...protectedPreview,
    WORKSPACE_PAYMENT_PROVIDER: "fallback",
  };
  const previewMode = await withEnvironment(
    checkoutPaymentProviderMode,
    environment
  );
  const productionMode = await withEnvironment(checkoutPaymentProviderMode, {
    ...environment,
    VERCEL_ENV: "production",
  });
  expect(
    selectCheckoutPaymentProvider(previewMode, syntheticCustomer, retry)
  ).toBe("mock");
  expect(
    selectCheckoutPaymentProvider(
      previewMode,
      { name: "Customer", email: testEmailAddress("customer") },
      retry
    )
  ).toBe("nexi");
  expect(
    selectCheckoutPaymentProvider(productionMode, syntheticCustomer, retry)
  ).toBe("nexi");
});
