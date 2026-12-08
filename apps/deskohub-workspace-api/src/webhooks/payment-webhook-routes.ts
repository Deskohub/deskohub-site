import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { capturePaymentAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import type { PaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { paymentProviderSettings } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";
import { paymentWebhookRefusal } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-webhook-disposition";
import type {
  WebhookErrorCode,
  WebhookFailure,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-webhook-processor";
import { processMockPaymentWebhookRpc } from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import { processNexiWebhookRpc } from "@deskohub/workspace-backend/features/checkout/nexi-webhook-rpc";
import { flushServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import { readJsonBody } from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import type { WebhookReceipt } from "@deskohub/workspace-backend/shared/backend/webhook-disposition";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import type {
  MockPaymentWebhookRefused,
  NexiWebhookRefused,
  NexiWebhookRequest,
  WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { webhookRoute } from "./webhook-route";

type RecordedAnalytics = typeof WebhookPaymentAnalytics.Type;

/** A processed delivery: its receipt, its analytics, and the tags it made stale. */
interface SettledPaymentDelivery {
  readonly result: {
    readonly result: WebhookReceipt;
    readonly analytics: readonly RecordedAnalytics[];
  };
  readonly invalidated: readonly WorkspaceCacheTag[];
}

/** A refused delivery: why, and the analytics recorded before the refusal. */
interface RefusedPaymentDelivery {
  readonly failure: WebhookFailure;
  readonly eventId?: string | undefined;
  readonly orderId?: string | undefined;
  readonly analytics: readonly RecordedAnalytics[];
}

/**
 * What the payment webhook routes run for a delivery. Each step brings its
 * own dependencies.
 */
export interface PaymentWebhookSettlement {
  readonly nexi: (
    input: typeof NexiWebhookRequest.Type
  ) => Effect.Effect<SettledPaymentDelivery, NexiWebhookRefused>;
  readonly mock: (
    input: typeof NexiWebhookRequest.Type
  ) => Effect.Effect<SettledPaymentDelivery, MockPaymentWebhookRefused>;
  /** Sends the payment analytics a delivery recorded; never fails. */
  readonly captureAnalytics: (
    events: readonly RecordedAnalytics[]
  ) => Effect.Effect<void>;
  /** Queues the website's cache refresh; never fails. */
  readonly invalidateCache: (
    tags: readonly WorkspaceCacheTag[]
  ) => Effect.Effect<void>;
}

/** The database and Cloud Tasks publisher one delivery's settlement uses. */
const settlementDependencies = Layer.mergeAll(
  WorkspaceDatabaseAdvisoryLock.Default,
  ConfiguredCloudTasksPublisher
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

const paymentWebhookSettlementLive: PaymentWebhookSettlement = {
  nexi: (input) =>
    processNexiWebhookRpc(input).pipe(Effect.provide(settlementDependencies)),
  mock: (input) =>
    processMockPaymentWebhookRpc(input).pipe(
      Effect.provide(settlementDependencies)
    ),
  // Cloud Run throttles the CPU once the response is sent, so the events are
  // flushed before it, within the flush's own deadline.
  captureAnalytics: (events) =>
    events.length === 0
      ? Effect.void
      : Effect.andThen(capturePaymentAnalytics(events), flushServerAnalytics),
  invalidateCache: (tags) =>
    Effect.flatMap(CacheInvalidation, (cache) => cache.invalidate(tags)).pipe(
      Effect.provide(WorkerCacheInvalidation)
    ),
};

/**
 * Settles one payment provider's delivery. A body that is not JSON is
 * rejected, and one that fails to arrive is retried. The recorded analytics
 * are sent whether or not the backend refused the delivery; a processed
 * delivery's cache tags are queued here, while the backend queues a refused
 * one's itself.
 */
const paymentWebhook =
  <P extends PaymentProvider, Refused extends RefusedPaymentDelivery>(options: {
    readonly code: (failure: WebhookFailure) => WebhookErrorCode<P>;
    readonly settle: (
      input: typeof NexiWebhookRequest.Type
    ) => Effect.Effect<SettledPaymentDelivery, Refused>;
    readonly settlement: PaymentWebhookSettlement;
  }) =>
  (request: Request) =>
    readJsonBody(request).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              paymentWebhookRefusal({
                errorCode: options.code("parse_failed"),
                failure: "parse_failed",
              })
            ),
          onSome: Effect.succeed,
        })
      ),
      Effect.flatMap((notification) =>
        options.settle({ notification }).pipe(
          Effect.tapError((refused) =>
            options.settlement.captureAnalytics(refused.analytics)
          ),
          Effect.mapError(({ failure, eventId, orderId }) =>
            paymentWebhookRefusal({
              errorCode: options.code(failure),
              failure,
              eventId,
              orderId,
            })
          )
        )
      ),
      Effect.tap(({ result }) =>
        options.settlement.captureAnalytics(result.analytics)
      ),
      Effect.tap(({ invalidated }) =>
        options.settlement.invalidateCache(invalidated)
      ),
      Effect.map(({ result }) => result.result),
      Effect.tap((receipt) =>
        Effect.logInfo("Payment webhook processed", receipt)
      )
    );

/**
 * POST /webhooks/nexi receives Nexi payment notifications; the backend
 * verifies each with Nexi before settling it. POST /webhooks/mock-payment
 * takes the mock provider's notifications and exists only where mock
 * payments are on (a protected preview), so elsewhere it answers 404.
 */
export const paymentWebhookRoutes = (
  settlement: PaymentWebhookSettlement = paymentWebhookSettlementLive
) =>
  Layer.merge(
    webhookRoute({
      path: "/webhooks/nexi",
      operation: "nexiWebhook",
      failureMessage: "Nexi webhook processing failed",
      handle: paymentWebhook({
        code: (failure): WebhookErrorCode<"nexi"> => `nexi_webhook_${failure}`,
        settle: settlement.nexi,
        settlement,
      }),
    }),
    // The settings are fixed per process, so the route is mounted or not.
    // Settings that cannot be read leave mock payments off.
    Layer.unwrap(
      paymentProviderSettings.pipe(
        Effect.catchDefect((cause) =>
          Effect.as(
            Effect.logWarning("Payment provider settings unreadable", {
              cause,
            }),
            { mockEnabled: false }
          )
        ),
        Effect.map(({ mockEnabled }) =>
          mockEnabled
            ? webhookRoute({
                path: "/webhooks/mock-payment",
                operation: "mockPaymentWebhook",
                failureMessage: "Mock payment webhook processing failed",
                handle: paymentWebhook({
                  code: (failure): WebhookErrorCode<"mock"> =>
                    `mock_webhook_${failure}`,
                  settle: settlement.mock,
                  settlement,
                }),
              })
            : Layer.empty
        )
      )
    )
  );
