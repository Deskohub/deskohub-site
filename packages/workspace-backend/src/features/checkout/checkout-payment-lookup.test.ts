import { expect, test } from "bun:test";
import { NexiCorrelationIdSchema } from "@deskohub/nexi";
import {
  NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
  NEXI_HPP_REQUEST_NOT_SENT_STATUS,
} from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { Effect, Layer, Result } from "effect";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import {
  configured,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { PaymentRetryProviderCheck } from "./backend/checkout/payment-retry-provider-check";
import {
  disabledCheckoutPaymentFailure,
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "./checkout-payment-host.test-utils";
import { checkoutProviderLookup } from "./checkout-payment-lookup";
import { paymentRetryProviderCheck } from "./prepare-payment-retry-rpc";

const correlationId = NexiCorrelationIdSchema.make(
  "corr-preview-payment-lookup"
);
forbidCheckoutNetwork();

test("unverified, omitted, worker, mismatched, and forged preview lookup settings fail closed without ambient Nexi", async () => {
  for (const { settings, providers } of refusedCheckoutProviders()) {
    for (const mockPayments of [false, true]) {
      const result = await checkoutProviderLookup(mockPayments).pipe(
        Effect.provide(
          Layer.mergeAll(
            providers,
            unusedWorkspaceDatabase,
            configured(withNexiCredentials(settings))
          )
        ),
        Effect.result,
        Effect.runPromise
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: disabledCheckoutPaymentFailure,
      });
    }
  }
});

test("ordinary lookups offer Nexi and require an explicit request for test payments", async () => {
  for (const settings of [
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_DEPLOYMENT_STAGE: "development" },
    { WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
    {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PAYMENT_PROVIDER: "mock",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass",
    },
    {},
  ] satisfies Settings[]) {
    const resolved = await checkoutProviderLookup(false).pipe(
      Effect.provide(
        Layer.merge(unusedWorkspaceDatabase, configured(settings))
      ),
      Effect.runPromise
    );
    expect(resolved.lookup("mock")).toBeUndefined();
    const nexiLookup = resolved.lookup("nexi");
    expect(nexiLookup).toBeDefined();
    if (!nexiLookup) continue;
    const nexiFailure = await nexiLookup({
      providerOrderId: "ordinary-nexi-order",
      correlationId,
    }).pipe(
      Effect.provide(configured(settings)),
      Effect.result,
      Effect.runPromise
    );
    expect(nexiFailure).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PaymentProviderError",
        message: "Nexi order lookup unavailable.",
      },
    });
  }
});

test("only ordinary test stages allow an explicit retry after an unsent Nexi request", async () => {
  const fallbackAttempt = {
    provider: "nexi" as const,
    providerOrderId: "nexi-fallback-order",
    failureCode: NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
    lastProviderStatus: NEXI_HPP_REQUEST_NOT_SENT_STATUS,
    securityToken: null,
    providerRedirectUrl: null,
    amount: { value: 30_000, exponent: 2, currency: "CZK" },
  };
  const checkFallback = (stage: string) =>
    Effect.flatMap(PaymentRetryProviderCheck, (service) =>
      service.check({
        attempt: fallbackAttempt,
        reservation: { correlationId },
      })
    ).pipe(
      Effect.provide(
        paymentRetryProviderCheck(true, true).pipe(
          Layer.provideMerge(
            Layer.merge(
              unusedWorkspaceDatabase,
              configured({ WORKSPACE_DEPLOYMENT_STAGE: stage })
            )
          )
        )
      ),
      Effect.result,
      Effect.runPromise
    );

  for (const stage of ["preview", "sandbox"]) {
    expect(await checkFallback(stage)).toEqual(Result.succeed("ended_unpaid"));
  }
  const productionFallback = await checkFallback("production");
  expect(productionFallback).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PaymentRetryUnavailableError",
      message: "The payment provider could not be asked.",
    },
  });
});
