import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { PaymentProviderMode } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { Effect, Layer } from "effect";
import type { INexiWebhookService } from "@/features/checkout/backend/payment/nexi-webhook.service";

const nexiWebhookModule = await import(
  "@/features/checkout/backend/payment/nexi-webhook.service"
);
const { NexiWebhookProcessingError } = nexiWebhookModule;

type NexiWebhookFailureCode = InstanceType<
  typeof NexiWebhookProcessingError
>["errorCode"];

let failureCode: NexiWebhookFailureCode | undefined;
const notifications: Parameters<
  INexiWebhookService["processNotification"]
>[0][] = [];

const fakeNexiWebhookService = Layer.succeed(
  nexiWebhookModule.NexiWebhookService,
  {
    processNotification: (payload) => {
      notifications.push(payload);
      return failureCode
        ? Effect.fail(
            new NexiWebhookProcessingError({
              errorCode: failureCode,
              message: "Nexi webhook test failure",
            })
          )
        : Effect.succeed({ status: "accepted" as const });
    },
  }
);

mock.module("@/features/checkout/backend/payment/nexi-webhook.service", () => ({
  ...nexiWebhookModule,
  nexiWebhookServiceLive: fakeNexiWebhookService,
}));

let configuredMode: PaymentProviderMode = "nexi";
const selectionModule = await import(
  "@/features/checkout/backend/payment/payment-provider-selection"
);
mock.module(
  "@/features/checkout/backend/payment/payment-provider-selection",
  () => ({
    ...selectionModule,
    paymentProviderSettings: Effect.sync(() => ({
      mockPreview: true,
      mode: configuredMode,
      mockEnabled: configuredMode !== "nexi",
    })),
  })
);

const environment = await import("@/env");
const initialStage = environment.env.VERCEL_ENV;
const testEnv = { ...environment.env };
mock.module("@/env", () => ({ ...environment, env: testEnv }));

const { GET, POST } = await import("./route");

test("reports the configured provider mode to preview readiness checks", async () => {
  try {
    for (const mode of ["nexi", "mock", "fallback"] as const) {
      configuredMode = mode;
      const response = await GET();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "ok",
        endpoint: "/api/preview-payments/nexi",
        paymentProvider: mode,
      });
    }
  } finally {
    configuredMode = "nexi";
  }
});

const notify = (body: string) =>
  POST(
    new Request("https://workspace.test/api/preview-payments/nexi", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
  );

test("production refuses preview probes and notifications before processing", async () => {
  testEnv.VERCEL_ENV = "production";
  try {
    expect((await GET()).status).toBe(404);
    expect((await notify("{")).status).toBe(404);
  } finally {
    testEnv.VERCEL_ENV = initialStage;
  }
});

describe("POST /api/preview-payments/nexi", () => {
  beforeEach(() => {
    failureCode = undefined;
    notifications.length = 0;
  });

  test("acknowledges a processed notification with its status", async () => {
    const response = await notify('{"event":"payment.charge.created.v2"}');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      '{"message":"Webhook received","status":"accepted"}'
    );
    expect(notifications).toEqual([{ event: "payment.charge.created.v2" }]);
  });

  test("processes a notification whose ignored field overflows a number", async () => {
    const response = await notify(
      '{"event":"payment.charge.created.v2","extension":1e400}'
    );

    expect(response.status).toBe(200);
    expect(notifications).toEqual([
      {
        event: "payment.charge.created.v2",
        extension: Number.POSITIVE_INFINITY,
      },
    ]);
  });

  test("rejects a body that is not JSON without processing it", async () => {
    const response = await notify("not json");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Webhook processing failed",
      code: "nexi_webhook_parse_failed",
    });
    expect(notifications).toHaveLength(0);
  });

  test("declines a security token mismatch so Nexi stops retrying", async () => {
    failureCode = "nexi_webhook_verification_mismatch";

    const response = await notify("{}");

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      error: "Webhook processing failed",
      code: "nexi_webhook_verification_mismatch",
    });
  });

  test("asks Nexi to retry a notification whose fulfillment failed", async () => {
    failureCode = "nexi_webhook_fulfillment_failed";

    const response = await notify("{}");

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Webhook processing failed",
      code: "nexi_webhook_fulfillment_failed",
    });
  });
});
