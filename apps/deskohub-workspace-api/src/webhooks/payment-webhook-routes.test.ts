import { afterEach, expect, test } from "bun:test";
import { sendPaymentAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import type { AnalyticsCaptureClient } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import { reservationInvalidationTags } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import {
  MockPaymentWebhookRefused,
  NexiWebhookRefused,
} from "@deskohub/workspace-rpc";
import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, type Schema } from "effect";
import { call, disposeServers, serve } from "../worker-route.test-utils";
import {
  type PaymentWebhookSettlement,
  paymentWebhookRoutes,
} from "./payment-webhook-routes";

const production = { WORKSPACE_DEPLOYMENT_STAGE: "production" };
const mockPreview = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass",
  WORKSPACE_PAYMENT_PROVIDER: "mock",
};

const notification = { eventId: "synthetic-event", securityToken: "synthetic" };
const refusal = {
  failure: "verification_mismatch",
  eventId: "synthetic-event",
  orderId: "synthetic-order",
  analytics: [],
} as const;

const settled: Schema.Json[] = [];
const queued: (readonly WorkspaceCacheTag[])[] = [];
let refuse: NexiWebhookRefused["failure"] | undefined;

const settle = (notification: Schema.Json) =>
  Effect.sync(() => {
    settled.push(notification);
    return {
      result: {
        result: { status: "accepted", eventId: "synthetic-event" },
      },
      invalidated: reservationInvalidationTags,
    };
  });

const settlement: PaymentWebhookSettlement = {
  nexi: ({ notification }) =>
    refuse
      ? Effect.fail(new NexiWebhookRefused({ ...refusal, failure: refuse }))
      : settle(notification),
  mock: ({ notification }) =>
    refuse
      ? Effect.fail(
          new MockPaymentWebhookRefused({ ...refusal, failure: refuse })
        )
      : settle(notification),
  invalidateCache: (tags) =>
    Effect.sync(() => {
      queued.push(tags);
    }),
};

const post = (
  path: string,
  environment: Record<string, string>,
  body: string = JSON.stringify(notification)
) =>
  call(path, serve(paymentWebhookRoutes(settlement), environment), {
    method: "POST",
    body,
  });

afterEach(async () => {
  settled.length = 0;
  queued.length = 0;
  refuse = undefined;
  await disposeServers();
});

test("settles a Nexi notification and queues its cache tags", async () => {
  const response = await post("/webhooks/nexi", production);

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({
    message: expect.any(String),
    status: "accepted",
  });
  expect(settled).toEqual([notification]);
  expect(queued).toEqual([reservationInvalidationTags]);
});

test("flushes a settlement's analytics once, before the answer", async () => {
  const clientKey = Symbol.for("@deskohub-workspace/analytics/capture-client");
  const previousClient: unknown = Reflect.get(globalThis, clientKey);
  let flushes = 0;
  Reflect.set(globalThis, clientKey, {
    capture: () => undefined,
    flush: async () => {
      flushes += 1;
    },
  } satisfies AnalyticsCaptureClient);
  const recorded = {
    kind: "completed" as const,
    attempt: {
      id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
      workspaceReservationId: null,
      provider: "nexi" as const,
      amount: { value: 35_000, exponent: 2, currency: "CZK" },
    },
    timestamp: "2099-07-01T09:30:00Z",
  };

  try {
    const response = await call(
      "/webhooks/nexi",
      serve(
        paymentWebhookRoutes({
          ...settlement,
          nexi: ({ notification }) =>
            settle(notification).pipe(sendPaymentAnalytics([recorded])),
        }),
        production
      ),
      { method: "POST", body: JSON.stringify(notification) }
    );

    expect(response.status).toBe(200);
    expect(flushes).toBe(1);
  } finally {
    Reflect.set(globalThis, clientKey, previousClient);
  }
});

test("settles a notification with an extra number too large to be finite", async () => {
  const response = await post(
    "/webhooks/nexi",
    production,
    '{"eventId":"synthetic-event","extra":1e400}'
  );

  expect(response.status).toBe(200);
  expect(settled).toEqual([
    { eventId: "synthetic-event", extra: Number.POSITIVE_INFINITY },
  ]);
});

test("rejects a body that is not JSON without settling it", async () => {
  const response = await post("/webhooks/nexi", production, "{");

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "nexi_webhook_parse_failed",
  });
  expect(settled).toEqual([]);
  expect(queued).toEqual([]);
});

test.each([
  ["verification_mismatch", 202],
  ["inactive_provider", 202],
  ["verification_failed", 500],
  ["unsupported_order_kind", 500],
  ["transition_failed", 500],
] as const)(
  "answers a Nexi refusal for %s with %i and queues nothing",
  async (failure, status) => {
    refuse = failure;

    const response = await post("/webhooks/nexi", production);

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({
      code: `nexi_webhook_${failure}`,
    });
    expect(queued).toEqual([]);
  }
);

test("serves no public GET on the Nexi webhook", async () => {
  const response = await call(
    "/webhooks/nexi",
    serve(paymentWebhookRoutes(settlement), production)
  );

  expect(response.status).toBe(404);
});

test.each([
  ["production", production],
  [
    "a preview without the bypass secret",
    { ...mockPreview, VERCEL_AUTOMATION_BYPASS_SECRET: "" },
  ],
  [
    "a preview configured for Nexi",
    { ...mockPreview, WORKSPACE_PAYMENT_PROVIDER: "nexi" },
  ],
  ["a sandbox", { ...mockPreview, WORKSPACE_DEPLOYMENT_STAGE: "sandbox" }],
])(
  "answers the mock webhook with an empty 404 in %s",
  async (_, environment) => {
    const response = await post("/webhooks/mock-payment", environment);

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(settled).toEqual([]);
  }
);

test("settles a mock notification where mock payments are on", async () => {
  const response = await post("/webhooks/mock-payment", mockPreview);

  expect(response.status).toBe(200);
  expect(settled).toEqual([notification]);
  expect(queued).toEqual([reservationInvalidationTags]);
});

test("answers a mock refusal with its disposition and the mock code", async () => {
  refuse = "inactive_provider";

  const response = await post("/webhooks/mock-payment", mockPreview);

  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({
    code: "mock_webhook_inactive_provider",
  });
  expect(queued).toEqual([]);
});

test("rejects a mock body that is not JSON", async () => {
  const response = await post(
    "/webhooks/mock-payment",
    mockPreview,
    "not json"
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "mock_webhook_parse_failed",
  });
  expect(settled).toEqual([]);
});

test("answers a delivery whose body fails to arrive with a retry", async () => {
  const response = await call(
    "/webhooks/nexi",
    serve(paymentWebhookRoutes(settlement), production),
    {
      method: "POST",
      body: new ReadableStream({
        start: (controller) => controller.error(new Error("connection reset")),
      }),
    }
  );

  expect(response.status).toBe(500);
  expect(settled).toEqual([]);
});
