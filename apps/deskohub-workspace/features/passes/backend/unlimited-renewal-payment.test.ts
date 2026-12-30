import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import type { NexiOrder } from "@deskohub/nexi";
import {
  ExternalAPIError,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import type { PaymentAttemptRow } from "@deskohub/workspace-backend/db/schema";
import { CheckoutAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics.service";
import type {
  OrderPaymentHandler,
  PaymentOrder,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handler";
import { OrderPaymentHandlers } from "@deskohub/workspace-backend/features/checkout/backend/payment/order-payment-handlers.service";
import { toPaymentAttempt } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import type { PaymentLifecycleTransition } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle-state";
import { settleUnlimitedRenewalPayment } from "@deskohub/workspace-backend/features/passes/backend/unlimited-renewal-payment";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { Temporal } from "@js-temporal/polyfill";
import { ConfigProvider, Effect, Layer } from "effect";

const orderId = orderIdSchema.make("d23e3524-5167-4e27-a3a6-c3fc275cf572");
const attemptId = paymentAttemptIdSchema.make("renewal-attempt");
const providerOrderId = NexiOrderIdSchema.make("renewal-provider-order");
const operationId = NexiOperationIdSchema.make("renewal-operation");
const amount = { value: 5000, exponent: 2, currency: "CZK" } as const;

const transition = {
  attempt: toPaymentAttempt({
    id: attemptId,
    workspaceReservationId: null,
    orderId,
    provider: "nexi",
    providerOrderId,
    securityToken: null,
    state: "paid",
    refundState: "not_required",
    refundTargetValue: null,
    refundedAmountValue: null,
    refundedAt: null,
    refundOperationCount: null,
    refundedAtSource: null,
    refundCheckedAt: null,
    amountValue: amount.value,
    amountExponent: amount.exponent,
    currency: amount.currency,
    providerRedirectUrl: null,
    lastWebhookEventId: null,
    lastProviderOperationId: null,
    lastProviderStatus: null,
    unpaidOutcome: null,
    failureCode: null,
    providerOrderCreatedAt: null,
    createdAt: Temporal.Instant.from("2026-12-12T00:00:00Z"),
    updatedAt: Temporal.Instant.from("2026-12-12T00:00:00Z"),
  } satisfies PaymentAttemptRow),
  changed: true,
  timestamp: Temporal.Instant.from("2026-12-12T00:00:00Z"),
} satisfies PaymentLifecycleTransition;

const order = (overrides: Partial<NexiOrder> = {}): NexiOrder => ({
  orderId: providerOrderId,
  amount: "5000",
  currency: "CZK",
  authorizedAmount: "5000",
  capturedAmount: "5000",
  reportedStatus: {
    orderId: providerOrderId,
    authorizedAmount: "5000",
    capturedAmount: "5000",
  },
  operations: [
    {
      orderId: providerOrderId,
      operationId,
      operationType: "AUTHORIZATION",
      operationResult: "EXECUTED",
      amount: "5000",
      currency: "CZK",
    },
  ],
  ...overrides,
});

const declinedOrder = (operationResult: string) =>
  order({
    authorizedAmount: "0",
    capturedAmount: "0.00",
    reportedStatus: {
      orderId: providerOrderId,
      authorizedAmount: "0",
      capturedAmount: "0.00",
    },
    operations: [
      {
        orderId: providerOrderId,
        operationId,
        operationType: "AUTHORIZATION",
        operationResult,
        amount: "5000",
        currency: "CZK",
      },
    ],
  });

const runSettlement = async (
  providerOrder: NexiOrder | ExternalAPIError,
  {
    minutesSinceStart = 1,
    settled = transition,
  }: {
    readonly minutesSinceStart?: number;
    readonly settled?: PaymentLifecycleTransition;
  } = {}
) => {
  const paymentCompleted = mock(() => Effect.void);
  const paymentFailed = mock(() => Effect.void);
  const paymentAbandoned = mock(() => Effect.void);
  const scheduleFulfillment = mock(() => Effect.void);
  const paymentOrder = {
    id: orderId,
    correlationId: "renewal-correlation",
    activePaymentAttemptId: attemptId,
    paymentState: "pending",
    fulfillmentState: "not_started",
    logFields: {},
  } satisfies PaymentOrder;
  const markPaid = mock(
    (_input: Parameters<OrderPaymentHandler["markPaid"]>[0]) =>
      Effect.succeed(settled)
  );
  const markTerminal = mock(
    (_input: Parameters<OrderPaymentHandler["markTerminal"]>[0]) =>
      Effect.succeed(settled)
  );
  const handler = {
    load: () => Effect.succeed(paymentOrder),
    markPaid,
    markTerminal,
    scheduleFulfillment,
    fulfill: () => Effect.die("not used"),
    resumeRecovery: () => Effect.die("not used"),
    startRecovery: () => Effect.die("not used"),
    admitProvider: () => Effect.die("not used"),
    admitInternal: () => Effect.die("not used"),
    attachProviderSession: () => Effect.die("not used"),
  } satisfies NonNullable<
    Parameters<typeof OrderPaymentHandlers.make>[0]["pass-purchase"]
  >;
  const handlers = OrderPaymentHandlers.make({ "pass-purchase": handler }, () =>
    Effect.succeed("pass-purchase")
  );
  const config = ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    VERCEL_ENV: "production",
    NEXI_API_KEY: "synthetic-key",
    NEXI_API_ORIGIN: "https://nexi.test.invalid",
  });
  const result = await Effect.runPromise(
    settleUnlimitedRenewalPayment({
      orderId,
      attemptId,
      providerOrderId,
      amount,
      startedAt: Temporal.Now.instant().subtract({
        minutes: minutesSinceStart,
      }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(NexiService, {
            getOrder: () =>
              providerOrder instanceof ExternalAPIError
                ? Effect.fail(providerOrder)
                : Effect.succeed(providerOrder),
          }),
          Layer.succeed(OrderPaymentHandlers, handlers),
          Layer.mock(CheckoutAnalytics, {
            paymentCompleted,
            paymentFailed,
            paymentAbandoned,
          })
        )
      ),
      Effect.provideService(ConfigProvider.ConfigProvider, config)
    )
  );
  return {
    result,
    markPaid,
    markTerminal,
    paymentAbandoned,
    paymentCompleted,
    paymentFailed,
    scheduleFulfillment,
  };
};

test("settles Nexi's implicit-capture AUTHORIZATION EXECUTED response as paid", async () => {
  const settlement = await runSettlement(order());

  expect(settlement.result).toBe("paid");
  expect(settlement.markPaid).toHaveBeenCalledWith(
    expect.objectContaining({
      orderId,
      id: attemptId,
      providerOperationId: operationId,
      providerStatus: "EXECUTED",
    })
  );
  expect(settlement.markTerminal).not.toHaveBeenCalled();
  expect(settlement.scheduleFulfillment).toHaveBeenCalledWith({
    orderId,
    paymentAttemptId: attemptId,
  });
});

test("counts a renewal payment only when it became paid now", async () => {
  const paid = await runSettlement(order());
  expect(paid.paymentCompleted.mock.calls).toEqual([
    [{ attempt: transition.attempt, timestamp: transition.timestamp }],
  ]);

  const repeated = await runSettlement(order(), {
    settled: {
      ...transition,
      changed: false,
    },
  });
  expect(repeated.result).toBe("paid");
  expect(repeated.paymentCompleted).not.toHaveBeenCalled();
});

test("reports a renewal payment that ended unpaid only when it ended now", async () => {
  const ended = {
    attempt: transition.attempt,
    timestamp: transition.timestamp,
  };
  const declined = await runSettlement(declinedOrder("DECLINED"));
  expect(declined.paymentFailed.mock.calls).toEqual([
    [{ ...ended, failureReason: "nexi_payment_failed" }],
  ]);
  expect(declined.paymentAbandoned).not.toHaveBeenCalled();

  const cancelled = await runSettlement(declinedOrder("CANCELED"));
  expect(cancelled.paymentAbandoned.mock.calls).toEqual([[ended]]);
  expect(cancelled.paymentFailed).not.toHaveBeenCalled();

  const repeated = await runSettlement(declinedOrder("DECLINED"), {
    settled: {
      ...transition,
      changed: false,
    },
  });
  expect(repeated.result).toBe("failed");
  expect(repeated.paymentFailed).not.toHaveBeenCalled();
});

test("marks a decline terminal only when Nexi reports no moved or ambiguous funds", async () => {
  const settlement = await runSettlement(declinedOrder("DECLINED"));

  expect(settlement.result).toBe("failed");
  expect(settlement.markPaid).not.toHaveBeenCalled();
  expect(settlement.markTerminal).toHaveBeenCalledWith(
    expect.objectContaining({
      orderId,
      id: attemptId,
      state: "failed",
      failureCode: "nexi_payment_failed",
      providerOperationId: operationId,
    })
  );
});

test("keeps successful but incomplete capture evidence pending", async () => {
  const settlement = await runSettlement(
    order({
      capturedAmount: "0",
      operations: [
        {
          orderId: providerOrderId,
          operationId,
          operationType: "AUTHORIZATION",
          operationResult: "EXECUTED",
          amount: "5000",
          currency: "CZK",
        },
        {
          orderId: providerOrderId,
          operationId: NexiOperationIdSchema.make("decline-operation"),
          operationType: "CAPTURE",
          operationResult: "DECLINED",
          amount: "5000",
          currency: "CZK",
        },
      ],
    })
  );

  expect(settlement.result).toBe("pending");
  expect(settlement.markPaid).not.toHaveBeenCalled();
  expect(settlement.markTerminal).not.toHaveBeenCalled();
});

test("keeps an order with a mismatched reported amount pending", async () => {
  const settlement = await runSettlement(order({ amount: "5001" }));

  expect(settlement.result).toBe("pending");
  expect(settlement.markPaid).not.toHaveBeenCalled();
  expect(settlement.markTerminal).not.toHaveBeenCalled();
});

test("keeps an order with an operation from another provider order pending", async () => {
  const settlement = await runSettlement(
    order({
      operations: [
        {
          orderId: NexiOrderIdSchema.make("different-provider-order"),
          operationId,
          operationType: "AUTHORIZATION",
          operationResult: "EXECUTED",
          amount: "5000",
          currency: "CZK",
        },
      ],
    })
  );

  expect(settlement.result).toBe("pending");
  expect(settlement.markPaid).not.toHaveBeenCalled();
  expect(settlement.markTerminal).not.toHaveBeenCalled();
});

const withoutActivity = order({
  authorizedAmount: "0",
  capturedAmount: "0",
  operations: [],
});
const lookupFailure = (statusCode: number) =>
  new ExternalAPIError({
    service: "nexi",
    operation: "getOrder",
    message: "synthetic lookup failure",
    statusCode,
  });

test.each([
  ["Nexi doesn't know the order", lookupFailure(404)],
  ["the order has no payment activity", withoutActivity],
] as const)(
  "waits for a charge that may still arrive when %s, then ends it without a payment",
  async (_label, answer) => {
    const early = await runSettlement(answer, { minutesSinceStart: 29 });
    expect(early.result).toBe("pending");
    expect(early.markTerminal).not.toHaveBeenCalled();

    const late = await runSettlement(answer, { minutesSinceStart: 31 });
    expect(late.result).toBe("failed");
    expect(late.markTerminal).toHaveBeenCalledWith({
      orderId,
      id: attemptId,
      state: "expired",
      failureCode: "nexi_payment_never_arrived",
    });
    expect(late.markPaid).not.toHaveBeenCalled();
    expect(late.paymentCompleted).not.toHaveBeenCalled();
    expect(late.paymentFailed).not.toHaveBeenCalled();
    expect(late.paymentAbandoned).not.toHaveBeenCalled();
  }
);

test("never ends a charge because Nexi can't answer", async () => {
  const settlement = await runSettlement(lookupFailure(503), {
    minutesSinceStart: 600,
  });
  expect(settlement.result).toBe("pending");
  expect(settlement.markTerminal).not.toHaveBeenCalled();
});
