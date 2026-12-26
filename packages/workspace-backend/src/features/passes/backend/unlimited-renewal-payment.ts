import {
  isDeclinedNexiPaymentOperation,
  NexiCorrelationIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  getProviderOrderAbandonmentCutoff,
  hasProviderPaymentActivity,
} from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  currentInstant,
  currentPreciseInstant,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import { CheckoutAnalytics } from "../../checkout/backend/analytics/checkout-analytics.service";
import { NexiAmountFromWorkspaceMoney } from "../../checkout/backend/payment/nexi-amount.codec";
import { nexiCurrencyOverride } from "../../checkout/backend/payment/nexi-currency";
import { OrderPaymentHandlers } from "../../checkout/backend/payment/order-payment-handlers.service";

const encodeAmount = Schema.encodeEffect(NexiAmountFromWorkspaceMoney);

/** Reconciles one renewal order from Nexi facts before applying local payment transitions. */
export const settleUnlimitedRenewalPayment = Effect.fn(
  "settleUnlimitedRenewalPayment"
)(
  function* (input: {
    readonly orderId: OrderId;
    readonly attemptId: PaymentAttemptId;
    readonly providerOrderId: string;
    readonly amount: Money;
    /** When the charge was admitted, just before it was sent to Nexi. */
    readonly startedAt: Temporal.Instant;
  }) {
    const handler = (yield* OrderPaymentHandlers).byKind["pass-purchase"];
    if (!handler) return "pending" as const;

    const order = yield* handler.load(input.orderId);
    if (!order) return "pending" as const;
    if (order.activePaymentAttemptId !== input.attemptId) {
      return "pending" as const;
    }
    if (order.paymentState === "paid") {
      yield* handler.scheduleFulfillment({
        orderId: input.orderId,
        paymentAttemptId: input.attemptId,
      });
      return "paid" as const;
    }
    if (order.paymentState !== "pending") return "failed" as const;

    const nexi = yield* NexiService;
    const currencyOverride = yield* nexiCurrencyOverride;
    const expectedAmount = yield* encodeAmount(input.amount);
    const providerOrderId = NexiOrderIdSchema.make(input.providerOrderId);
    const lookup = yield* nexi
      .getOrder({
        orderId: providerOrderId,
        correlationId: NexiCorrelationIdSchema.make(order.correlationId),
      })
      .pipe(Effect.result);
    // The charge is sent once, right after its admission. If Nexi still has no
    // trace of it by now, the request never arrived and took no money.
    const mayStillArrive =
      Temporal.Instant.compare(
        yield* currentInstant,
        getProviderOrderAbandonmentCutoff(input.startedAt)
      ) < 0;
    const endLostCharge = () =>
      handler
        .markTerminal({
          orderId: input.orderId,
          id: input.attemptId,
          state: "expired",
          failureCode: "nexi_payment_never_arrived",
        })
        .pipe(Effect.as("failed" as const));
    if (lookup._tag === "Failure") {
      if (
        !mayStillArrive &&
        lookup.failure._tag === "ExternalAPIError" &&
        lookup.failure.statusCode === 404
      )
        return yield* endLostCharge();
      yield* Effect.logWarning(
        "Unlimited renewal payment lookup is inconclusive"
      );
      return "pending" as const;
    }

    const providerOrder = lookup.success;
    const expectedCurrency = currencyOverride ?? expectedAmount.currency;
    if (
      providerOrder.orderId !== providerOrderId ||
      providerOrder.reportedStatus?.orderId !== providerOrderId ||
      providerOrder.operations.some(
        (operation) => operation.orderId !== providerOrderId
      ) ||
      providerOrder.amount !== expectedAmount.amount ||
      providerOrder.currency !== expectedCurrency
    ) {
      yield* Effect.logWarning(
        "Unlimited renewal payment facts do not match the submitted order"
      );
      return "pending" as const;
    }

    if (
      !mayStillArrive &&
      !hasProviderPaymentActivity({
        operationCount: providerOrder.operations.length,
        authorizedAmount: providerOrder.authorizedAmount,
        capturedAmount: providerOrder.capturedAmount,
      })
    )
      return yield* endLostCharge();

    const executedPayment = providerOrder.operations.find(
      (operation) =>
        ["AUTHORIZATION", "CAPTURE"].includes(
          operation.operationType?.toUpperCase() ?? ""
        ) &&
        operation.operationResult?.toUpperCase() === "EXECUTED" &&
        (operation.amount === undefined ||
          operation.amount === expectedAmount.amount) &&
        (operation.currency === undefined ||
          operation.currency === expectedCurrency)
    );
    if (
      executedPayment &&
      providerOrder.capturedAmount === expectedAmount.amount
    ) {
      const transition = yield* handler.markPaid({
        orderId: input.orderId,
        id: input.attemptId,
        providerOperationId: executedPayment.operationId,
        providerStatus: executedPayment.operationResult,
        paidAt: yield* currentPreciseInstant,
      });
      if (transition.changed) {
        const analytics = yield* CheckoutAnalytics;
        yield* analytics.paymentCompleted({
          attempt: transition.attempt,
          timestamp: transition.timestamp,
        });
      }
      yield* handler.scheduleFulfillment({
        orderId: input.orderId,
        paymentAttemptId: input.attemptId,
      });
      return transition.settlement === "refund_required"
        ? ("failed" as const)
        : ("paid" as const);
    }

    const onlyDefinitiveDeclines =
      providerOrder.operations.length > 0 &&
      providerOrder.operations.every(isDeclinedNexiPaymentOperation) &&
      isAbsentOrZero(providerOrder.authorizedAmount) &&
      isAbsentOrZero(providerOrder.capturedAmount);
    if (onlyDefinitiveDeclines) {
      const decline = providerOrder.operations.at(-1);
      if (!decline) return "pending" as const;
      const providerStatus = decline.operationResult?.toUpperCase();
      const cancelled =
        providerStatus === "CANCELED" || providerStatus === "CANCELLED";
      const transition = yield* handler.markTerminal({
        orderId: input.orderId,
        id: input.attemptId,
        state: cancelled ? "cancelled" : "failed",
        failureCode,
        providerOperationId: decline.operationId,
        providerStatus: decline.operationResult,
      });
      if (transition.changed) {
        const analytics = yield* CheckoutAnalytics;
        const event = {
          attempt: transition.attempt,
          timestamp: transition.timestamp,
        };
        yield* cancelled
          ? analytics.paymentAbandoned(event)
          : analytics.paymentFailed({ ...event, failureReason: failureCode });
      }
      return "failed" as const;
    }

    return "pending" as const;
  },
  (effect, input) =>
    effect.pipe(
      Effect.annotateLogs({
        orderId: input.orderId,
        paymentAttemptId: input.attemptId,
      })
    )
);

const failureCode = "nexi_payment_failed";

const isAbsentOrZero = (value: string | undefined) =>
  value === undefined || /^0+(?:\.0+)?$/.test(value.trim());
