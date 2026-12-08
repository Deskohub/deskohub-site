import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WebhookPaymentAnalytics } from "@deskohub/workspace-rpc";
import { Effect, type Layer } from "effect";
import { catchRecoverableCause } from "../../../../shared/recoverable-cause";
import { CheckoutAnalytics } from "./checkout-analytics.service";
import { CheckoutAnalyticsLive } from "./checkout-analytics-live";

/**
 * Captures the payment analytics a backend call recorded but could not send,
 * over `checkoutAnalytics`. A capture failure is logged and never fails the
 * caller.
 */
export const makeCapturePaymentAnalytics = <E, R>(
  checkoutAnalytics: Layer.Layer<CheckoutAnalytics, E, R>
) =>
  Effect.fnUntraced(
    function* (events: readonly (typeof WebhookPaymentAnalytics.Type)[]) {
      if (!events.length) return;
      const analytics = yield* CheckoutAnalytics;
      for (const recorded of events) {
        const { attempt, timestamp } = recorded;
        const event = {
          attempt: {
            ...attempt,
            id: paymentAttemptIdSchema.make(attempt.id),
            workspaceReservationId:
              attempt.workspaceReservationId === null
                ? null
                : workspaceReservationIdSchema.make(
                    attempt.workspaceReservationId
                  ),
          },
          timestamp: Temporal.Instant.from(timestamp),
        };
        if (recorded.kind === "failed") {
          yield* analytics.paymentFailed({
            ...event,
            failureReason: recorded.failureReason,
          });
        } else if (recorded.kind === "started") {
          yield* analytics.paymentStarted(event);
        } else if (recorded.kind === "abandoned") {
          yield* analytics.paymentAbandoned(event);
        } else {
          yield* analytics.paymentCompleted(event);
        }
      }
    },
    (effect) =>
      effect.pipe(
        Effect.provide(checkoutAnalytics),
        catchRecoverableCause(() =>
          Effect.logWarning("Checkout payment analytics were not captured")
        )
      )
  );

/** Captures recorded payment analytics over the deployment's PostHog project. */
export const capturePaymentAnalytics = makeCapturePaymentAnalytics(
  CheckoutAnalyticsLive
);
