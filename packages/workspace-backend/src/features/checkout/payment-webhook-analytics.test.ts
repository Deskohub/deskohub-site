import { beforeEach, expect, mock, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  CheckoutAnalytics,
  type ICheckoutAnalytics,
} from "./backend/analytics/checkout-analytics.service";
import { PaymentProviders } from "./backend/payment/payment-provider";
import { recordSentPaymentAnalytics } from "./sent-payment-analytics.test-utils";

const attempt = {
  id: paymentAttemptIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  workspaceReservationId: workspaceReservationIdSchema.make(
    "72823c14-d2de-4a19-94ec-8b70ad590242"
  ),
  provider: "nexi" as const,
  amount: { value: 35_000, exponent: 2, currency: "CZK" },
};
const timestamp = Temporal.Instant.from("2099-07-01T09:30:00Z");

/** Whether the webhook refuses the notification after recording its events. */
let refuses = false;

const sent = await recordSentPaymentAnalytics();
const runtime = await import("./checkout-payment-runtime");
mock.module("./checkout-payment-runtime", () => ({
  ...runtime,
  paymentSettlementRuntime: ({
    analytics,
  }: {
    readonly analytics: ICheckoutAnalytics;
  }) =>
    Layer.merge(
      Layer.succeed(CheckoutAnalytics, analytics),
      Layer.mock(PaymentProviders)({})
    ),
}));

const settling = <E>(refusal: () => E) =>
  Effect.map(CheckoutAnalytics, (analytics) => ({
    processNotification: () =>
      Effect.gen(function* () {
        yield* analytics.paymentCompleted({ attempt, timestamp });
        yield* analytics.paymentAbandoned({ attempt, timestamp });
        if (refuses) return yield* Effect.fail(refusal());
        return { status: "accepted" as const, eventId: "synthetic-event" };
      }),
  }));

const nexi = await import("./backend/payment/nexi-webhook.service");
class NexiWebhookService extends nexi.NexiWebhookService {
  static Default = Layer.effect(
    nexi.NexiWebhookService,
    settling(
      () =>
        new nexi.NexiWebhookProcessingError({
          errorCode: "nexi_webhook_fulfillment_failed",
          message: "Synthetic refusal.",
        })
    )
  );
}
mock.module("./backend/payment/nexi-webhook.service", () => ({
  ...nexi,
  NexiWebhookService,
}));
const mockPayment = await import(
  "./backend/payment/mock-payment-webhook.service"
);
class MockPaymentWebhookService extends mockPayment.MockPaymentWebhookService {
  static layer = () =>
    Layer.effect(
      mockPayment.MockPaymentWebhookService,
      settling(
        () =>
          new mockPayment.MockPaymentWebhookError({
            errorCode: "mock_webhook_fulfillment_failed",
            failure: "fulfillment_failed",
            message: "Synthetic refusal.",
          })
      )
    );
}
mock.module("./backend/payment/mock-payment-webhook.service", () => ({
  ...mockPayment,
  MockPaymentWebhookService,
}));

const { processNexiWebhookRpc } = await import("./nexi-webhook-rpc");
const { processMockPaymentWebhookRpc } = await import("./mock-payment-rpc");

const dependencies = Layer.mergeAll(
  Layer.mock(WorkspaceDatabase)({}),
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  collectQueuePublications([]),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ WORKSPACE_DEPLOYMENT_STAGE: "preview" })
  )
);

const sentEvents = (["completed", "abandoned"] as const).map((kind) => ({
  kind,
  paymentAttemptId: attempt.id,
  timestamp: timestamp.toString(),
}));

beforeEach(() => {
  sent.length = 0;
  refuses = false;
});

test.each([
  ["Nexi", processNexiWebhookRpc],
  ["mock", processMockPaymentWebhookRpc],
] as const)(
  "sends the analytics of a %s notification itself and lists none in its answer",
  async (_provider, process) => {
    const settled = await Effect.runPromise(
      process({ notification: {} }).pipe(Effect.provide(dependencies))
    );
    expect(settled.result.analytics).toEqual([]);
    expect(sent).toEqual(sentEvents);

    sent.length = 0;
    refuses = true;
    const refused = await Effect.runPromiseExit(
      process({ notification: {} }).pipe(Effect.provide(dependencies))
    );
    expect(Exit.isFailure(refused)).toBe(true);
    expect(Exit.isFailure(refused) ? refused.cause.reasons : []).toMatchObject([
      { _tag: "Fail", error: { failure: "fulfillment_failed", analytics: [] } },
    ]);
    expect(sent).toEqual(sentEvents);
  }
);
