import { afterEach, expect, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WebhookPaymentAnalytics } from "@deskohub/workspace-rpc";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  type AnalyticsCaptureClient,
  flushServerAnalyticsAtEnd,
} from "../../../../shared/backend/analytics/analytics-event-delivery.service";
import { recordSentPaymentAnalytics } from "../../sent-payment-analytics.test-utils";
import { CheckoutAnalytics } from "./checkout-analytics.service";

const sent = await recordSentPaymentAnalytics();
const { makeCapturePaymentAnalytics, paymentAnalytics, sendPaymentAnalytics } =
  await import("./captured-payment-analytics");

const captureClientKey = Symbol.for(
  "@deskohub-workspace/analytics/capture-client"
);

const started: typeof WebhookPaymentAnalytics.Type = {
  kind: "started",
  attempt: {
    id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
    workspaceReservationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
    provider: "nexi",
    amount: { value: 35_000, exponent: 2, currency: "CZK" },
  },
  timestamp: "2099-07-01T09:30:00Z",
};

/** A PostHog that takes events and never answers a flush. */
const hangingPostHog = () => {
  const client = { flushes: 0 };
  Reflect.set(globalThis, captureClientKey, {
    capture: () => undefined,
    flush: () => {
      client.flushes += 1;
      return new Promise(() => undefined);
    },
  } satisfies AnalyticsCaptureClient);
  return client;
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, captureClientKey);
  sent.length = 0;
});

test("an empty payment receipt does not start the caller's analytics or database", async () => {
  const events: (typeof WebhookPaymentAnalytics.Type)[] = [];
  let starts = 0;
  const capture = makeCapturePaymentAnalytics(
    Layer.sync(CheckoutAnalytics, () => {
      starts += 1;
      return paymentAnalytics(events);
    })
  );

  await Effect.runPromise(capture([]));
  expect(starts).toBe(0);
  await Effect.runPromise(capture([started]));
  expect(starts).toBe(1);
  expect(events).toEqual([started]);
});

test.each([
  ["a step", <A, E, R>(step: Effect.Effect<A, E, R>) => step],
  ["a step whose request flushes at its end", flushServerAnalyticsAtEnd],
])("%s waits two seconds once for a PostHog that hangs", async (_, request) => {
  const client = hangingPostHog();

  await Effect.runPromise(
    Effect.gen(function* () {
      const step = yield* Effect.forkChild(
        Effect.succeed("paid").pipe(sendPaymentAnalytics([started]), request)
      );
      yield* TestClock.adjust("1999 millis");
      expect(step.pollUnsafe()).toBeUndefined();
      expect(sent).toHaveLength(1);
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(step)).toBe("paid");
    }).pipe(Effect.provide(TestClock.layer()))
  );

  expect(client.flushes).toBe(1);
});

test("records an abandoned payment like every other outcome", async () => {
  const events: (typeof WebhookPaymentAnalytics.Type)[] = [];
  await Effect.runPromise(
    paymentAnalytics(events).paymentAbandoned({
      attempt: {
        ...started.attempt,
        id: paymentAttemptIdSchema.make(started.attempt.id),
        workspaceReservationId: null,
      },
      timestamp: Temporal.Instant.from("2099-07-01T09:30:00Z"),
    })
  );
  expect(events.map(({ kind }) => kind)).toEqual(["abandoned"]);
});
