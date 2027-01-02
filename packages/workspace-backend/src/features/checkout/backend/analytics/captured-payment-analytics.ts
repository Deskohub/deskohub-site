import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WebhookPaymentAnalytics } from "@deskohub/workspace-rpc";
import { Duration, Effect, type Layer } from "effect";
import { flushServerAnalyticsUnlessAtEnd } from "../../../../shared/backend/analytics/analytics-event-delivery.service";
import { runToCompletion } from "../../../../shared/backend/run-to-completion";
import { catchRecoverableCause } from "../../../../shared/recoverable-cause";
import { waitWithinRequest } from "../../../../shared/request-time";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "./checkout-analytics.service";
import { CheckoutAnalyticsLive } from "./checkout-analytics-live";

export type RecordedPaymentAnalytics = typeof WebhookPaymentAnalytics.Type;

/** Records payment analytics in `events`, for `sendPaymentAnalytics`. */
export const paymentAnalytics = (
  events: RecordedPaymentAnalytics[]
): ICheckoutAnalytics => {
  const record =
    (
      kind: "started" | "completed" | "abandoned"
    ): ICheckoutAnalytics["paymentStarted"] =>
    ({ attempt, timestamp }) =>
      Effect.sync(() => {
        events.push({ kind, attempt, timestamp: timestamp.toString() });
      });
  return {
    paymentStarted: record("started"),
    paymentCompleted: record("completed"),
    paymentAbandoned: record("abandoned"),
    paymentFailed: ({ attempt, timestamp, failureReason }) =>
      Effect.sync(() => {
        events.push({
          kind: "failed",
          attempt,
          timestamp: timestamp.toString(),
          failureReason,
        });
      }),
    reservationStarted: () => Effect.void,
    reservationAbandoned: () => Effect.void,
    reservationCompleted: () => Effect.void,
    reservationFulfilled: () => Effect.void,
    availabilityResult: () => Effect.void,
    prePaymentOutcome: () => Effect.void,
  };
};

/**
 * Captures the payment analytics a backend call recorded, over
 * `checkoutAnalytics`. A capture failure is logged and never fails the
 * caller.
 */
export const makeCapturePaymentAnalytics = <E, R>(
  checkoutAnalytics: Layer.Layer<CheckoutAnalytics, E, R>
) =>
  Effect.fnUntraced(
    function* (events: readonly RecordedPaymentAnalytics[]) {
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
    (effect, events) =>
      // The API already sends settled events. An empty reply needs no
      // database or analytics service on the frontend.
      Effect.suspend(() =>
        events.length === 0
          ? Effect.void
          : Effect.provide(effect, checkoutAnalytics)
      ).pipe(
        catchRecoverableCause((cause) =>
          Effect.logWarning("Checkout payment analytics were not captured", {
            cause,
          })
        )
      )
  );

/** How long an answer waits for its events when its request's time is up. */
const leastAnalyticsWait = Duration.seconds(2);

const capturePaymentAnalytics = makeCapturePaymentAnalytics(
  CheckoutAnalyticsLive
);

/**
 * Sends the payment analytics a step records in `events` once the step ends,
 * failed or not. A payment changes state once, so its event has no second
 * chance: the step runs to its end after its caller hangs up, and the events
 * leave before the answer, since Cloud Run throttles the CPU once it is sent.
 * The answer waits for them only while its request has time.
 * A webhook route flushes for its whole request, so the step doesn't there.
 * PostHog keeps repeated events, so the step's answer must not list them for
 * the website to send again.
 */
export const sendPaymentAnalytics =
  (events: readonly RecordedPaymentAnalytics[]) =>
  <A, E, R>(step: Effect.Effect<A, E, R>) =>
    step.pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          events.length === 0
            ? Effect.void
            : waitWithinRequest(
                Effect.andThen(
                  capturePaymentAnalytics(events),
                  flushServerAnalyticsUnlessAtEnd
                ),
                { atLeast: leastAnalyticsWait }
              )
        )
      ),
      runToCompletion
    );
