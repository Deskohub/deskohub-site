import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  BackendUnavailable,
  NexiWebhookRefused,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Deferred, Effect, Layer } from "effect";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";

const orderId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const eventId = "synthetic-nexi-event";
const attempt = {
  id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
  workspaceReservationId: orderId,
  provider: "nexi" as const,
  amount: { value: 120_000, exponent: 2, currency: "CZK" },
};
const timestamp = "2099-07-01T09:30:00Z";
const paidFulfillment = {
  topic: "workspace-paid-fulfillment" as const,
  message: { orderId },
  options: { idempotencyKey: `paid-fulfillment:${orderId}` },
};
const latePaymentRecovery = {
  topic: "workspace-late-payment-recovery" as const,
  message: { paymentAttemptId: attempt.id },
  options: { idempotencyKey: `late-payment-recovery:${attempt.id}` },
};

const revalidateTag = mock(
  (_tag: string, _profile: { readonly expire: number }) => {}
);
const recordedAnalytics: string[] = [];
const localNotifications: unknown[] = [];
const remoteNotifications: unknown[] = [];
let queue = makeMemoryQueue();
let reply: Effect.Effect<unknown, unknown> = Effect.void;

mock.module("server-only", () => ({}));
const cache = await import("next/cache");
mock.module("next/cache", () => ({ ...cache, revalidateTag }));
mock.module("@/shared/backend/queue/vercel-queue-publisher", () => ({
  VercelQueuePublisher: Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.suspend(() =>
        Effect.flatMap(QueuePublisher, (current) =>
          current.publish(publication)
        ).pipe(Effect.provide(queue.layer))
      ),
  }),
}));
const analytics = await import("@/features/checkout/backend/analytics");
const recorder = (kind: string) => () =>
  Effect.sync(() => {
    recordedAnalytics.push(kind);
  });
mock.module("@/features/checkout/backend/analytics", () => ({
  CheckoutAnalytics: new Proxy(analytics.CheckoutAnalytics, {
    get: (target, key, receiver) =>
      key === "Live"
        ? Layer.mock(analytics.CheckoutAnalytics)({
            paymentCompleted: recorder("completed"),
            paymentFailed: recorder("failed"),
            paymentAbandoned: recorder("abandoned"),
          })
        : Reflect.get(target, key, receiver),
  }),
}));
const nexiWebhookModule = await import(
  "@/features/checkout/backend/payment/nexi-webhook.service"
);
mock.module("@/features/checkout/backend/payment/nexi-webhook.service", () => ({
  ...nexiWebhookModule,
  nexiWebhookServiceLive: Layer.succeed(nexiWebhookModule.NexiWebhookService, {
    processNotification: (payload) =>
      Effect.sync(() => {
        localNotifications.push(payload);
        return { status: "accepted" as const, eventId, orderId };
      }),
  }),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  RequestCaller: {
    public: (locale: string) => ({ correlationId: "synthetic", locale }),
  },
  withWorkspaceRpcClient: (
    _caller: { readonly locale: string },
    _preview: undefined,
    run: (client: {
      processNexiWebhook: (payload: {
        notification: unknown;
      }) => Effect.Effect<unknown, unknown>;
    }) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      processNexiWebhook: ({ notification }) =>
        Effect.suspend(() => {
          remoteNotifications.push(notification);
          return reply;
        }),
    }),
}));
const workspaceBackendPreview = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...workspaceBackendPreview,
  checkoutBackend: Effect.succeed({ transport: "remote", preview: undefined }),
}));

const { POST } = await import("./route");

const notify = (body: string, signal?: AbortSignal) =>
  POST(
    new Request("https://workspace.test/api/preview-payments/nexi", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      ...(signal && { signal }),
    })
  );

// Queue messages a backend may still return; the backend publishes them.
const returnedPublications = { publications: [latePaymentRecovery] };
const refused = (
  failure: ConstructorParameters<typeof NexiWebhookRefused>[0]["failure"]
) =>
  Effect.fail(
    new NexiWebhookRefused({
      failure,
      eventId,
      orderId,
      analytics: [],
      ...returnedPublications,
    })
  );

beforeEach(() => {
  queue = makeMemoryQueue();
  revalidateTag.mockClear();
  recordedAnalytics.length = 0;
  localNotifications.length = 0;
  remoteNotifications.length = 0;
});

describe("POST /api/preview-payments/nexi on the Workspace backend", () => {
  test("captures the backend's analytics and cache tags without publishing its queue messages", async () => {
    reply = Effect.succeed({
      result: {
        result: { status: "accepted", eventId, orderId },
        analytics: [
          { kind: "completed", attempt, timestamp },
          { kind: "abandoned", attempt, timestamp },
        ],
        publications: [paidFulfillment],
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    });

    const response = await notify('{"eventId":"synthetic"}');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Webhook received",
      status: "accepted",
    });
    expect(remoteNotifications).toEqual([{ eventId: "synthetic" }]);
    expect(localNotifications).toHaveLength(0);
    expect(queue.published()).toEqual([]);
    expect(revalidateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservationRecords, { expire: 0 }],
    ]);
    expect(recordedAnalytics).toEqual(["completed", "abandoned"]);
  });

  test.each([
    ["verification_mismatch", 202],
    ["late_payment", 202],
    ["verification_failed", 500],
    ["late_payment_recovery_failed", 500],
    ["fulfillment_failed", 500],
  ] as const)(
    "maps a backend %s refusal to HTTP %i",
    async (failure, status) => {
      reply = refused(failure);

      const response = await notify("{}");

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: "Webhook processing failed",
        code: `nexi_webhook_${failure}`,
      });
      expect(queue.published()).toEqual([]);
      expect(revalidateTag).not.toHaveBeenCalled();
      expect(localNotifications).toHaveLength(0);
    }
  );

  test("processes an order kind the backend has no handler for locally", async () => {
    reply = refused("unsupported_order_kind");

    const response = await notify('{"eventId":"pass"}');

    expect(response.status).toBe(200);
    expect(remoteNotifications).toEqual([{ eventId: "pass" }]);
    expect(localNotifications).toEqual([{ eventId: "pass" }]);
    expect(queue.published()).toHaveLength(0);
  });

  test("asks Nexi to retry when the backend is unavailable", async () => {
    reply = Effect.fail(new BackendUnavailable({ reason: "protocol" }));

    const response = await notify("{}");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Webhook processing failed",
      code: "nexi_webhook_transition_failed",
    });
    expect(localNotifications).toHaveLength(0);
  });

  test("finishes processing after Nexi disconnects", async () => {
    const controller = new AbortController();
    const started = Effect.runSync(Deferred.make<void>());
    reply = Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      yield* Effect.sleep("20 millis");
      return {
        result: {
          result: { status: "accepted", eventId, orderId },
          analytics: [],
        },
        invalidated: [workspaceCacheTags.reservationRecords],
      };
    });

    const response = notify("{}", controller.signal);
    await Effect.runPromise(Deferred.await(started));
    controller.abort();

    expect((await response).status).toBe(200);
    expect(revalidateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservationRecords, { expire: 0 }],
    ]);
  });
});
