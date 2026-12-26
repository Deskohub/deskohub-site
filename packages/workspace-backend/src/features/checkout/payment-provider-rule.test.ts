import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { PaymentProviders } from "./backend/payment/payment-provider";
import {
  checkoutPaymentMode,
  getProviderRuntime,
} from "./checkout-payment-runtime";
import { checkoutProviderLookup } from "./reopen-payment-page-rpc";

const atStage = <A, E>(
  stage: string | undefined,
  effect: Effect.Effect<A, E, WorkspaceDatabase>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.merge(
          unusedWorkspaceDatabase,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown(
              stage === undefined ? {} : { WORKSPACE_DEPLOYMENT_STAGE: stage }
            )
          )
        )
      )
    )
  );

/** What a caller who asks for test payments gets, from each way in. */
const testPayments = Effect.gen(function* () {
  const { providers } = yield* getProviderRuntime("mock");
  const { activeProviders } = yield* PaymentProviders.pipe(
    Effect.provide(providers)
  );
  const { lookup } = yield* checkoutProviderLookup(true);
  return {
    started: (yield* checkoutPaymentMode("mock")) === "mock",
    settled: activeProviders.includes("mock"),
    reopened: lookup("mock") !== undefined,
  };
});

test.each(["preview", "sandbox"])(
  "a test payment on a %s can be started, settled and reopened",
  async (stage) => {
    expect(await atStage(stage, testPayments)).toEqual({
      started: true,
      settled: true,
      reopened: true,
    });
  }
);

test.each([
  ["production", "production"],
  ["development", "development"],
  ["an unknown stage", "Preview "],
  ["an empty stage", ""],
  ["no stage", undefined],
])("test payments are impossible on %s", async (_name, stage) => {
  expect(await atStage(stage, testPayments)).toEqual({
    started: false,
    settled: false,
    reopened: false,
  });
});

test("a stored test payment is unavailable in production and never asks Nexi", async () => {
  const reading = Effect.gen(function* () {
    const { providers } = yield* getProviderRuntime("mock");
    const adapter = yield* PaymentProviders.pipe(
      Effect.map(({ forAttempt }) => forAttempt("mock")),
      Effect.provide(providers)
    );
    return yield* Effect.flip(
      adapter.lookup({
        providerOrderId: "mock-synthetic",
        correlationId: "synthetic-correlation",
      })
    );
  });
  expect(await atStage("production", reading)).toMatchObject({
    message: "Test payments are unavailable.",
  });
});
