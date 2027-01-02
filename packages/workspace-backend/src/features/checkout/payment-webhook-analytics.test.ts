import { beforeEach, expect, mock, test } from "bun:test";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { StandaloneHostFeatureFlagSources } from "../../features/feature-flags/backend/standalone-feature-flag-sources";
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
      Layer.succeed(PaymentProviders, {
        activeProviders: [],
        selectForCustomer: () =>
          Effect.die(new Error("The webhook selected a payment provider")),
        forAttempt: () => {
          throw new Error("The webhook reached a payment provider");
        },
      })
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
  static override Default = Layer.effect(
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
  static override layer = () =>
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

const database = await makeRecordingWorkspaceDatabase();
const dependencies = Layer.mergeAll(
  database.layer,
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  collectQueuePublications([]),
  StandaloneHostFeatureFlagSources,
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

/** Settles once accepted and once refused; both send the events themselves. */
const expectSentBySettlement = async (
  settle: () => Promise<
    Exit.Exit<
      { readonly result: { readonly analytics: readonly unknown[] } },
      unknown
    >
  >
) => {
  const settled = await settle();
  expect(Exit.isSuccess(settled) && settled.value.result.analytics).toEqual([]);
  expect(sent).toEqual(sentEvents);

  sent.length = 0;
  refuses = true;
  const refused = await settle();
  expect(Exit.isFailure(refused) ? refused.cause.reasons : []).toMatchObject([
    { _tag: "Fail", error: { failure: "fulfillment_failed", analytics: [] } },
  ]);
  expect(sent).toEqual(sentEvents);
};

test("a Nexi settlement sends its analytics and lists none in its answer", () =>
  expectSentBySettlement(() =>
    Effect.runPromiseExit(
      processNexiWebhookRpc({ notification: {} }).pipe(
        Effect.provide(dependencies)
      )
    )
  ));

test("a mock settlement sends its analytics and lists none in its answer", () =>
  expectSentBySettlement(() =>
    Effect.runPromiseExit(
      processMockPaymentWebhookRpc({ notification: {} }).pipe(
        Effect.provide(dependencies)
      )
    )
  ));
