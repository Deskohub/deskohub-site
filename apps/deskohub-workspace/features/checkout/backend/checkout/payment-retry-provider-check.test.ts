import { PaymentProvidersFromNexi } from "../payment/payment-providers";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  ExternalAPIError,
  NetworkError,
  NexiCorrelationIdSchema,
  type NexiOrder,
  NexiOrderIdSchema,
  NexiRuntimeConfig,
  NexiService,
} from "@deskohub/nexi";
import { NEXI_HPP_REQUEST_NOT_SENT_STATUS } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { ConfigProvider, Effect, Layer, type Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { PaymentRetryProviderCheck } from "./payment-retry-provider-check";
import { PaymentRetryUnavailableError } from "./payment-retry-unavailable";

type RetryAttempt = Parameters<
  typeof PaymentRetryProviderCheck.Service.check
>[0]["attempt"];
const amount = { value: 29_000, exponent: 2, currency: "CZK" };
const correlationId = NexiCorrelationIdSchema.make("correlation-id");
const providerOrderId = NexiOrderIdSchema.make("provider-order-id");

const check = (
  order: Partial<NexiOrder> | ExternalAPIError | NetworkError,
  attempt: RetryAttempt = {
    provider: "nexi",
    providerOrderId,
    unpaidOutcome: null,
    lastProviderStatus: null,
    securityToken: null,
    providerRedirectUrl: null,
    amount,
  },
  connectionFallback = false
) =>
  checkWithNexi(
    Layer.mock(NexiService, {
      getOrder: () =>
        order instanceof Error
          ? Effect.fail(order)
          : Effect.succeed({
              orderId: providerOrderId,
              operations: [],
              reportedStatus: {
                orderId: order.orderId ?? providerOrderId,
                authorizedAmount: order.authorizedAmount,
                capturedAmount: order.capturedAmount,
                lastOperationTime: order.lastOperationTime,
                lastOperationType: order.lastOperationType,
              },
              ...order,
            }),
    }),
    attempt,
    connectionFallback
  );

const checkWithNexi = (
  nexi: Layer.Layer<NexiService>,
  attempt: RetryAttempt,
  connectionFallback = false
) =>
  PaymentRetryProviderCheck.pipe(
    Effect.flatMap((providerCheck) =>
      providerCheck.check({
        attempt,
        reservation: { correlationId },
      })
    ),
    Effect.provide(
      PaymentRetryProviderCheck.Default.pipe(
        Layer.provide(PaymentProvidersFromNexi.pipe(Layer.provide(nexi)))
      )
    ),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(
          connectionFallback
            ? {
                VERCEL_ENV: "preview",
                WORKSPACE_PAYMENT_PROVIDER: "fallback",
                VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic",
              }
            : { VERCEL_ENV: "preview", WORKSPACE_PAYMENT_PROVIDER: "nexi" }
        ).pipe(ConfigProvider.orElse(ConfigProvider.fromEnv()))
      )
    ),
    Effect.result,
    Effect.runPromise
  );

const fallbackAttempt = {
  provider: "nexi",
  providerOrderId,
  unpaidOutcome: "fallback_eligible",
  lastProviderStatus: null,
  securityToken: null,
  providerRedirectUrl: null,
  amount,
} satisfies RetryAttempt;
const reportedAmount = {
  amount: String(amount.value),
  currency: "EUR", // The test environment uses the sandbox currency override.
};

const checkNexiResponse = (
  response: Schema.Json,
  attempt: RetryAttempt = fallbackAttempt
) =>
  checkWithNexi(
    NexiService.Live.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(NexiRuntimeConfig, {
            baseUrl: "https://nexi.example.test",
            apiKey: "test-api-key",
            apiTimeout: 1000,
          }),
          Layer.succeed(
            FetchHttpClient.Fetch,
            Object.assign(async () => Response.json(response), {
              preconnect: globalThis.fetch.preconnect,
            })
          )
        )
      )
    ),
    attempt
  );

describe("PaymentRetryProviderCheck", () => {
  test.each([
    ["no operation", []],
    [
      "a failed 3-D Secure authorization",
      [{ operationType: "AUTHORIZATION", operationResult: "THREEDS_FAILED" }],
    ],
    [
      "an abandoned authorization",
      [{ operationType: "AUTHORIZATION", operationResult: "CANCELED" }],
    ],
  ])("lets a payment with %s be retried", async (_name, operations) => {
    expect(await check({ operations })).toMatchObject({
      success: "ended_unpaid",
    });
  });

  test.each([
    [
      "an executed authorization",
      {
        operations: [
          { operationType: "AUTHORIZATION", operationResult: "EXECUTED" },
        ],
      },
    ],
    [
      "a pending operation",
      {
        operations: [{ operationType: "CAPTURE", operationResult: "PENDING" }],
      },
    ],
    [
      "a voided authorization",
      { operations: [{ operationType: "VOID", operationResult: "EXECUTED" }] },
    ],
    [
      "an operation of unknown type",
      {
        operations: [
          { operationType: "CARD_VERIFICATION", operationResult: "DECLINED" },
        ],
      },
    ],
    ["an authorized amount", { authorizedAmount: "29000" }],
    ["a captured amount", { capturedAmount: "29000" }],
  ])("refuses while the provider shows %s", async (_name, order) => {
    expect(await check(order)).toMatchObject({ success: "may_settle" });
  });

  test("reports an attempt without a provider order", async () => {
    expect(
      await check({}, { ...fallbackAttempt, providerOrderId: null })
    ).toMatchObject({
      success: "no_provider_order",
    });
  });

  test("fails as unavailable when the provider can't be asked", async () => {
    expect(await check(new NetworkError({ message: "network" }))).toMatchObject(
      {
        failure: expect.any(PaymentRetryUnavailableError),
      }
    );
  });

  test("allows a marked attempt only when Nexi reports no payment activity", async () => {
    expect(await check(reportedAmount, fallbackAttempt)).toMatchObject({
      success: "ended_unpaid",
    });
  });

  test.each([
    [
      "declined authorization",
      {
        operations: [
          { operationType: "AUTHORIZATION", operationResult: "THREEDS_FAILED" },
        ],
      },
    ],
    [
      "abandoned capture",
      {
        operations: [{ operationType: "CAPTURE", operationResult: "CANCELED" }],
      },
    ],
    [
      "pending capture",
      {
        operations: [{ operationType: "CAPTURE", operationResult: "PENDING" }],
      },
    ],
    ["operation summary", { lastOperationType: "AUTHORIZATION" }],
    [
      "operation time without details",
      { lastOperationTime: "2026-01-01T00:00:00Z" },
    ],
    ["authorized amount", { authorizedAmount: "1" }],
    ["malformed captured amount", { capturedAmount: "unknown" }],
    ["different order ID", { orderId: NexiOrderIdSchema.make("other-order") }],
    ["different order amount", { amount: "1" }],
    ["different order currency", { currency: "USD" }],
  ] satisfies Array<[string, Partial<NexiOrder>]>)(
    "blocks the marked retry when Nexi reports %s",
    async (_description, order) => {
      expect(
        await check({ ...reportedAmount, ...order }, fallbackAttempt)
      ).toMatchObject({
        success: "may_settle",
      });
    }
  );

  test("blocks the marked retry on a response without order details", async () => {
    expect(await check({}, fallbackAttempt)).toMatchObject({
      success: "may_settle",
    });
  });

  test.each([
    [{ authorizedAmount: "" }, "may_settle"],
    [{ capturedAmount: "" }, "may_settle"],
    [{ lastOperationTime: "" }, "may_settle"],
    [{ lastOperationType: "" }, "may_settle"],
    [{ authorizedAmount: "0", capturedAmount: "0" }, "ended_unpaid"],
  ])(
    "checks amounts and progress as reported by Nexi (%j)",
    async (progress, decision) => {
      expect(
        await checkNexiResponse({
          orderStatus: {
            order: { ...reportedAmount, orderId: providerOrderId },
            ...progress,
          },
          operations: [],
        })
      ).toMatchObject({ success: decision });
    }
  );

  test("requires an order ID in the response even when amount and currency match", async () => {
    expect(
      await checkNexiResponse({
        amount: reportedAmount,
        operations: [],
      })
    ).toMatchObject({ success: "may_settle" });
  });

  test("keeps the normal Nexi retry rules for an unmarked attempt", async () => {
    expect(
      await checkNexiResponse(
        {
          orderStatus: {
            order: { ...reportedAmount, orderId: providerOrderId },
            authorizedAmount: "",
          },
          operations: [],
        },
        { ...fallbackAttempt, unpaidOutcome: null }
      )
    ).toMatchObject({ success: "ended_unpaid" });
  });

  test("rejects conflicting order IDs in the response", async () => {
    expect(
      await checkNexiResponse({
        orderId: "different-order-id",
        orderStatus: { order: { ...reportedAmount, orderId: providerOrderId } },
        operations: [],
      })
    ).toMatchObject({ success: "may_settle" });
  });

  test("requires Nexi to report the operations list", async () => {
    const response = {
      orderStatus: { order: { ...reportedAmount, orderId: providerOrderId } },
    };

    expect(await checkNexiResponse(response)).toMatchObject({
      success: "may_settle",
    });
    expect(
      await checkNexiResponse(response, {
        ...fallbackAttempt,
        unpaidOutcome: null,
      })
    ).toMatchObject({ success: "ended_unpaid" });
  });

  test.each([
    ["different amounts", { ...reportedAmount, amount: "1" }, "may_settle"],
    [
      "different currencies",
      { ...reportedAmount, currency: "USD" },
      "may_settle",
    ],
    ["matching amount and currency", reportedAmount, "ended_unpaid"],
  ] as const)(
    "checks both reported amount fields with %s",
    async (_description, orderAmount, decision) => {
      expect(
        await checkNexiResponse({
          amount: reportedAmount,
          orderStatus: { order: { ...orderAmount, orderId: providerOrderId } },
          operations: [],
        })
      ).toMatchObject({ success: decision });
    }
  );

  test.each([
    new NetworkError({ message: "network" }),
    new ExternalAPIError({
      service: "Nexi",
      operation: "getOrder",
      statusCode: 404,
    }),
  ])("blocks the marked retry on a failed lookup", async (error) => {
    expect(await check(error, fallbackAttempt)).toMatchObject({
      failure: expect.any(PaymentRetryUnavailableError),
    });
  });
});

describe("an attempt that ended without a payment page", () => {
  const withoutPage = { ...fallbackAttempt, unpaidOutcome: null };
  const missingOrder = new ExternalAPIError({
    service: "Nexi",
    operation: "getOrder",
    statusCode: 404,
  });

  test("ended unpaid once Nexi holds no order for it", async () => {
    expect(await check(missingOrder, withoutPage)).toMatchObject({
      success: "ended_unpaid",
    });
  });

  test("stays unread while Nexi can't be asked", async () => {
    expect(
      await check(new NetworkError({ message: "network" }), withoutPage)
    ).toMatchObject({ failure: expect.any(PaymentRetryUnavailableError) });
  });

  test("isn't assumed of one whose page was opened", async () => {
    expect(
      await check(missingOrder, {
        ...withoutPage,
        securityToken: "synthetic-token",
        providerRedirectUrl: "https://example.test/hosted",
      })
    ).toMatchObject({ failure: expect.any(PaymentRetryUnavailableError) });
  });
});

const requestNotSentAttempt = {
  ...fallbackAttempt,
  lastProviderStatus: NEXI_HPP_REQUEST_NOT_SENT_STATUS,
};

test("only bypasses Nexi lookup for an unattached request on fallback Preview", async () => {
  const nexiDown = new NetworkError({ message: "provider unavailable" });
  expect(await check(nexiDown, requestNotSentAttempt, true)).toMatchObject({
    success: "ended_unpaid",
  });

  for (const result of [
    await check(nexiDown, requestNotSentAttempt),
    await check(nexiDown, fallbackAttempt, true),
    await check(
      nexiDown,
      {
        ...requestNotSentAttempt,
        providerRedirectUrl: "https://example.test/hosted",
      },
      true
    ),
  ]) {
    expect(result).toMatchObject({
      failure: { _tag: "PaymentRetryUnavailableError" },
    });
  }
});

test("production requires Nexi to confirm that the unattached order is missing", async () => {
  const attempt = {
    ...requestNotSentAttempt,
    unpaidOutcome: "request_not_sent" as const,
  };
  const missing = new ExternalAPIError({
    service: "Nexi",
    operation: "getOrder",
    statusCode: 404,
  });
  expect(await check(missing, attempt)).toMatchObject({
    success: "ended_unpaid",
  });
  expect(
    await check(missing, { ...attempt, securityToken: "synthetic-token" })
  ).toMatchObject({
    failure: { _tag: "PaymentRetryUnavailableError" },
  });
});
