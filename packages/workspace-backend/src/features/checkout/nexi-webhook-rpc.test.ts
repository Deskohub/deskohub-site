import { beforeEach, expect, mock, test } from "bun:test";
import {
  paymentAttemptIdSchema,
  storedWebhookEventIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  findReservationOrderId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { NexiWebhookRefused } from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import type { WebhookEvent } from "../../db/schema";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import type { ICheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import type { PaymentAttemptWithOrderKind } from "./backend/repositories/payment-attempt.repository";

const reservationId = workspaceReservationIdSchema.make(
  "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5"
);
const orderId = Option.getOrThrow(findReservationOrderId(reservationId));
const createdAt = Temporal.Instant.from("2099-06-01T10:00:00Z");
const notification = {
  eventId: "synthetic-event",
  securityToken: "synthetic-token",
  operation: {
    orderId: "synthetic-provider-order",
    operationId: "synthetic-operation",
    operationType: "CAPTURE",
    operationResult: "EXECUTED",
    operationAmount: "35000",
    operationCurrency: "CZK",
  },
};
const attempt = (
  orderKind: PaymentAttemptWithOrderKind["orderKind"]
): PaymentAttemptWithOrderKind => ({
  orderId,
  orderKind,
  isSharedWindowCard: false,
  id: paymentAttemptIdSchema.make("synthetic-attempt"),
  workspaceReservationId: reservationId,
  provider: "nexi",
  providerOrderId: notification.operation.orderId,
  state: "pending",
  amount: { value: 35_000, exponent: 2, currency: "CZK" },
  securityToken: notification.securityToken,
  providerRedirectUrl: "https://provider.example.test/pay",
  providerOrderCreatedAt: createdAt,
  lastWebhookEventId: null,
  lastProviderOperationId: null,
  lastProviderStatus: null,
  failureCode: null,
  refundState: "not_required",
  refundTargetValue: null,
  refundedAmountValue: null,
  refundedAt: null,
  refundCheckedAt: null,
  createdAt,
  updatedAt: createdAt,
});
const processedEvent: WebhookEvent = {
  id: storedWebhookEventIdSchema.make("synthetic-row"),
  provider: "nexi",
  eventId: notification.eventId,
  legacyEventId: notification.eventId,
  paymentAttemptId: null,
  providerOrderId: notification.operation.orderId,
  receivedAt: createdAt,
  processedAt: createdAt,
  state: "processed",
  errorCode: null,
  createdAt,
  updatedAt: createdAt,
};

let storedAttempt: PaymentAttemptWithOrderKind | null = null;
const webhookWrites: string[] = [];

const recordWrite = (name: string) => () =>
  Effect.sync(() => {
    webhookWrites.push(name);
  });

const webhookEvents = await import(
  "./backend/repositories/webhook-event.repository"
);
mock.module("./backend/repositories/webhook-event.repository", () => ({
  ...webhookEvents,
  WebhookEventRepository: new Proxy(webhookEvents.WebhookEventRepository, {
    get: (target, key, receiver) =>
      key === "Default"
        ? Layer.mock(webhookEvents.WebhookEventRepository)({
            insertReceived: () =>
              Effect.sync(() => {
                webhookWrites.push("insertReceived");
                return { status: "duplicate" as const, event: processedEvent };
              }),
            markProcessed: recordWrite("markProcessed"),
            markFailed: recordWrite("markFailed"),
            linkPaymentAttempt: recordWrite("linkPaymentAttempt"),
          })
        : Reflect.get(target, key, receiver),
  }),
}));
const paymentAttempts = await import(
  "./backend/repositories/payment-attempt.repository"
);
mock.module("./backend/repositories/payment-attempt.repository", () => ({
  ...paymentAttempts,
  PaymentAttemptRepository: new Proxy(
    paymentAttempts.PaymentAttemptRepository,
    {
      get: (target, key, receiver) =>
        key === "Default"
          ? Layer.mock(paymentAttempts.PaymentAttemptRepository)({
              findByProviderOrderId: () => Effect.succeed(storedAttempt),
            })
          : Reflect.get(target, key, receiver),
    }
  ),
}));

const { processNexiWebhookRpc } = await import("./nexi-webhook-rpc");
const { paymentSettlementRuntime } = await import("./checkout-payment-runtime");
const { OrderPaymentHandlers } = await import(
  "./backend/payment/order-payment-handlers.service"
);

const syntheticConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    DOTYPOS_API_URL: "https://dotypos.example.test",
    DOTYPOS_BRANCH_ID: "1",
    DOTYPOS_CLIENT_ID: "synthetic-client",
    DOTYPOS_CLIENT_SECRET: "synthetic-secret",
    DOTYPOS_CLOUD_ID: "1",
    DOTYPOS_EMPLOYEE_ID: "1",
    DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
  })
);

// The pool connects lazily; these tests never reach the database.
const database = Layer.mergeAll(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://workspace:workspace@127.0.0.1:1/workspace",
      maxConnections: 1,
    })
  )
);

// Stands in for the Cloud Tasks publisher the handler layer binds.
const published: QueuePublication[] = [];

const processNotification = (
  payload: typeof notification | { readonly unexpected: true }
) =>
  Effect.runPromiseExit(
    processNexiWebhookRpc({ notification: { ...payload } }).pipe(
      Effect.provide(
        Layer.mergeAll(
          database,
          syntheticConfig,
          collectQueuePublications(published)
        )
      )
    )
  );

const refusalOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" && reason.error instanceof NexiWebhookRefused
          ? [reason.error]
          : []
      )
    : [];

beforeEach(() => {
  storedAttempt = null;
  webhookWrites.length = 0;
  published.length = 0;
});

test("refuses an order kind without a handler before recording the event", async () => {
  storedAttempt = attempt("pass-purchase");

  const [refusal] = refusalOf(await processNotification(notification));

  expect(refusal?.failure).toBe("unsupported_order_kind");
  expect(refusal?.eventId).toBe(notification.eventId);
  expect(refusal?.orderId).toBe(notification.operation.orderId);
  expect(refusal?.publications).toEqual([]);
  expect(webhookWrites).toEqual([]);
});

test("returns a processed duplicate as a mutation with nothing to publish", async () => {
  storedAttempt = attempt("reservation");

  const exit = await processNotification(notification);

  expect(exit).toEqual(
    Exit.succeed({
      result: {
        result: {
          status: "duplicate",
          eventId: notification.eventId,
          orderId: notification.operation.orderId,
        },
        analytics: [],
        publications: [],
      },
      invalidated: [],
    })
  );
  expect(published).toEqual([]);
  expect(webhookWrites).toEqual(["insertReceived"]);
});

test("refuses a notification that does not decode without writing", async () => {
  const [refusal] = refusalOf(await processNotification({ unexpected: true }));

  expect(refusal?.failure).toBe("parse_failed");
  expect(webhookWrites).toEqual([]);
});

test.each(["nexi", "mock"] as const)(
  "collects reservation fulfillment for %s and registers mock pass settlement",
  async (provider) => {
    const publications: QueuePublication[] = [];
    const analytics: ICheckoutAnalytics = {
      paymentStarted: () => Effect.void,
      paymentCompleted: () => Effect.void,
      paymentAbandoned: () => Effect.void,
      paymentFailed: () => Effect.void,
      reservationStarted: () => Effect.void,
      reservationAbandoned: () => Effect.void,
      reservationCompleted: () => Effect.void,
      reservationFulfilled: () => Effect.void,
      availabilityResult: () => Effect.void,
      prePaymentOutcome: () => Effect.void,
    };
    const config =
      provider === "mock"
        ? ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              WORKSPACE_DEPLOYMENT_STAGE: "preview",
            })
          )
        : syntheticConfig;
    const kinds = await Effect.runPromise(
      Effect.gen(function* () {
        const handlers = yield* OrderPaymentHandlers;
        yield* handlers.byKind.reservation?.fulfill(orderId) ?? Effect.void;
        return Object.keys(handlers.byKind);
      }).pipe(
        Effect.provide(
          paymentSettlementRuntime({
            provider,
            analytics,
            publications,
          }).pipe(Layer.provideMerge(Layer.merge(database, config)))
        )
      )
    );

    expect(kinds).toEqual(
      provider === "mock" ? ["reservation", "pass-purchase"] : ["reservation"]
    );
    expect(publications).toEqual([
      {
        topic: "workspace-paid-fulfillment",
        message: { orderId },
        options: expect.objectContaining({
          idempotencyKey: `paid-fulfillment:${orderId}`,
        }),
      },
    ]);
  }
);
