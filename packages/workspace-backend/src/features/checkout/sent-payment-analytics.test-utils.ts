import { mock } from "bun:test";
import { Effect, Layer } from "effect";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "./backend/analytics/checkout-analytics.service";

interface SentPaymentAnalytics {
  readonly kind: "started" | "completed" | "failed" | "abandoned";
  readonly paymentAttemptId: string;
  readonly timestamp: string;
}

/**
 * Records the payment events the backend sends itself. Call it before
 * importing a module that sends them.
 */
export const recordSentPaymentAnalytics = async () => {
  const sent: SentPaymentAnalytics[] = [];
  const record =
    (
      kind: SentPaymentAnalytics["kind"]
    ): ICheckoutAnalytics["paymentStarted"] =>
    ({ attempt, timestamp }) =>
      Effect.sync(() => {
        sent.push({
          kind,
          paymentAttemptId: attempt.id,
          timestamp: timestamp.toString(),
        });
      });
  const live = await import("./backend/analytics/checkout-analytics-live");
  mock.module("./backend/analytics/checkout-analytics-live", () => ({
    ...live,
    CheckoutAnalyticsLive: Layer.mock(CheckoutAnalytics)({
      paymentStarted: record("started"),
      paymentCompleted: record("completed"),
      paymentFailed: record("failed"),
      paymentAbandoned: record("abandoned"),
    }),
  }));
  return sent;
};
