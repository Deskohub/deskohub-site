import { describe, expect, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Option, Schema } from "effect";
import {
  AnalyticsEventDelivery,
  type AnalyticsEventMessage,
} from "../../../../shared/backend/analytics/analytics-event-delivery.service";
import {
  ServerAnalytics,
  ServerAnalyticsDeployment,
} from "../../../../shared/backend/analytics/server-analytics.service";
import { WorkspaceServerEventRequestContextLayer } from "../../../../shared/backend/analytics/workspace-server-analytics";
import { CheckoutAnalytics } from "./checkout-analytics.service";
import { CheckoutAnalyticsDefault } from "./checkout-analytics-live";
import { ReservationAnalyticsPerson } from "./reservation-analytics-person";

const recordCheckoutAnalytics = () => {
  const messages: AnalyticsEventMessage[] = [];
  const analytics = ServerAnalytics.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AnalyticsEventDelivery, {
          send: (message) => Effect.sync(() => void messages.push(message)),
        }),
        Layer.succeed(ServerAnalyticsDeployment, {
          environment: "development",
          serviceName: "workspace-test",
          serviceNamespace: "deskohub-test",
        }),
        WorkspaceServerEventRequestContextLayer
      )
    )
  );
  const layer = CheckoutAnalyticsDefault.pipe(
    Layer.provide(
      Layer.mergeAll(
        analytics,
        Layer.succeed(ReservationAnalyticsPerson, {
          linkedAccount: () => Effect.succeed(Option.none()),
        })
      )
    )
  );
  return { layer, messages };
};

describe("Checkout analytics over Workspace server analytics", () => {
  test("captures a completed payment's revenue for its reservation", async () => {
    const reservationId = Schema.decodeSync(workspaceReservationIdSchema)(
      "019edbcf-5026-7ecc-821b-eda46998eaaa"
    );
    const attemptId = Schema.decodeSync(paymentAttemptIdSchema)(
      "019edbd2-82f7-7cc0-8536-f2b3874d62d5"
    );
    const { layer, messages } = recordCheckoutAnalytics();

    await Effect.flatMap(CheckoutAnalytics, (analytics) =>
      analytics.paymentCompleted({
        attempt: {
          id: attemptId,
          workspaceReservationId: reservationId,
          provider: "nexi",
          amount: { value: 35_000, exponent: 2, currency: "CZK" },
        },
        timestamp: Temporal.Instant.from("2026-06-17T12:00:00.000Z"),
      })
    ).pipe(Effect.provide(layer), Effect.runPromise);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      distinctId: reservationId,
      event: "payment completed",
    });
    expect(messages[0]?.properties).toMatchObject({
      $process_person_profile: false,
      agent_category: "unclassified",
      currency: "CZK",
      payment_attempt_id: attemptId,
      reservation_id: reservationId,
      revenue: 350,
    });
  });

  test("sends a pass payment's amount and day, without an identifier", async () => {
    const attempt = {
      id: Schema.decodeSync(paymentAttemptIdSchema)(
        "019edbd2-82f7-7cc0-8536-f2b3874d62d5"
      ),
      // Pass purchases have no reservation.
      workspaceReservationId: null,
      provider: "nexi" as const,
      amount: { value: 115_000, exponent: 2, currency: "CZK" },
    };
    const timestamp = Temporal.Instant.from("2026-12-22T23:30:11.393118Z");
    const { layer, messages } = recordCheckoutAnalytics();

    await Effect.flatMap(CheckoutAnalytics, (analytics) =>
      Effect.all([
        analytics.paymentStarted({ attempt, timestamp }),
        analytics.paymentCompleted({ attempt, timestamp }),
        analytics.paymentAbandoned({ attempt, timestamp }),
        analytics.paymentFailed({
          attempt,
          failureReason: "nexi_payment_failed",
          timestamp,
        }),
      ])
    ).pipe(
      // A trace's logs name the order and account.
      Effect.withSpan("synthetic pass payment"),
      Effect.provide(layer),
      Effect.runPromise
    );

    const sent = {
      $process_person_profile: false,
      currency: "CZK",
      "deployment.environment.name": "development",
      provider: "nexi",
      revenue: 1150,
      "service.name": "workspace-test",
      "service.namespace": "deskohub-test",
    };
    expect(
      messages.map(({ event, properties }) => [event, properties])
    ).toEqual([
      ["payment started", sent],
      ["payment completed", sent],
      ["payment abandoned", sent],
      ["payment failed", { ...sent, failure_reason: "nexi_payment_failed" }],
    ]);
    // The stored instant would find the order. In Prague it's the 23rd.
    expect(messages.map((message) => message.timestamp.toString())).toEqual(
      Array.from({ length: 4 }, () => "2026-12-23T11:00:00Z")
    );
    // No two events share an identity, so they can't be linked either.
    const identities = messages.flatMap(({ distinctId, uuid }) => [
      distinctId,
      uuid,
    ]);
    expect(new Set<string>(identities).size).toBe(8);
    expect(identities.join()).not.toContain(attempt.id);
  });

  test("keeps a pass payment at noon in Prague on the days the clocks change", async () => {
    const { layer, messages } = recordCheckoutAnalytics();

    await Effect.flatMap(CheckoutAnalytics, (analytics) =>
      Effect.forEach(
        // Each is before the change that day, so in the day's first UTC offset.
        ["2026-03-29T00:30:00Z", "2026-10-24T22:30:00Z"],
        (timestamp) =>
          analytics.paymentCompleted({
            attempt: {
              id: Schema.decodeSync(paymentAttemptIdSchema)(
                "019edbd2-82f7-7cc0-8536-f2b3874d62d5"
              ),
              workspaceReservationId: null,
              provider: "nexi",
              amount: { value: 115_000, exponent: 2, currency: "CZK" },
            },
            timestamp: Temporal.Instant.from(timestamp),
          })
      )
    ).pipe(Effect.provide(layer), Effect.runPromise);

    expect(messages.map((message) => message.timestamp.toString())).toEqual([
      "2026-03-29T10:00:00Z",
      "2026-10-25T11:00:00Z",
    ]);
  });
});
