import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  checkoutPaymentProviderMode,
  paymentProviderSettings,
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
