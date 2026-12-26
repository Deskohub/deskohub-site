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

  // A pass purchase's attempts have no reservation, so a lost reply about one
  // loses no event.
  test("sends nothing for a payment without a reservation", async () => {
    const { layer, messages } = recordCheckoutAnalytics();
    const attempt = {
      id: Schema.decodeSync(paymentAttemptIdSchema)(
        "019edbd2-82f7-7cc0-8536-f2b3874d62d5"
      ),
      workspaceReservationId: null,
      provider: "nexi" as const,
      amount: { value: 35_000, exponent: 2, currency: "CZK" },
    };
    const timestamp = Temporal.Instant.from("2026-06-17T12:00:00.000Z");

    await Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentStarted({ attempt, timestamp });
      yield* analytics.paymentCompleted({ attempt, timestamp });
      yield* analytics.paymentFailed({
        attempt,
        timestamp,
        failureReason: "nexi_declined",
      });
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(messages).toEqual([]);
  });
});
