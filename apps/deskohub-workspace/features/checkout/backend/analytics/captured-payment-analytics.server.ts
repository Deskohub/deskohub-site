import "server-only";

import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WebhookPaymentAnalytics } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";

/**
 * Captures the payment analytics a backend call recorded but could not send.
 * A capture failure is logged and never fails the caller.
 */
export const capturePaymentAnalytics = Effect.fnUntraced(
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
      Effect.provide(CheckoutAnalytics.Live),
      catchRecoverableCause(() =>
        Effect.logWarning("Checkout payment analytics were not captured")
      )
    )
);
