import { afterEach, describe, expect, mock, test } from "bun:test";
import type { AnyValue } from "@opentelemetry/api-logs";
import { Data, Effect } from "effect";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const workspaceLogs = captureWorkspaceLogs();
const nextServer = await import("next/server");

// Outside a Next request, scheduling the telemetry flush would log a warning.
mock.module("next/server", () => ({ ...nextServer, after: () => undefined }));

const { defineWebhookRoute, WebhookRefusal } = await import("./service-route");

class TestJobError extends Data.TaggedError("TestJobError")<{
  readonly message: string;
}> {}

const severities = (operation: string) =>
  workspaceLogs
    .records()
    .filter(({ attributes }) => attributes?.operation === operation)
    .map(({ severityText }) => severityText);

// The logger serializes structured log values to JSON strings.
const parseLogged = (value: AnyValue | undefined) => JSON.parse(String(value));

/** The structured fields passed beside the message of the first match. */
const fieldsAt = (operation: string, severity: string) => {
  const record = workspaceLogs
    .records()
    .find(
      ({ attributes, severityText }) =>
        attributes?.operation === operation && severityText === severity
    );
  return Array.isArray(record?.body) ? parseLogged(record.body[1]) : undefined;
};

afterEach(() => {
  workspaceLogs.reset();
});

describe("Webhook routes", () => {
  const webhookRequest = () =>
    new Request("https://workspace.test/api/webhooks/test", { method: "POST" });

  test("answers only a receipt's status and reason after the message", async () => {
    const POST = defineWebhookRoute(
      { operation: "test.webhook.receipt", failureMessage: "Test failed" },
      () =>
        Effect.succeed({
          orderId: "private-order",
          reason: "unknown event",
          status: "ignored",
        })
    );

    const response = await POST(webhookRequest());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      '{"message":"Webhook received","status":"ignored","reason":"unknown event"}'
    );
  });

  test.each([
    {
      disposition: { kind: "declined", severity: "fatal" },
      status: 202,
      logs: ["fatal"],
    },
    {
      disposition: { kind: "rejected", status: 400, severity: "error" },
      status: 400,
      logs: ["error"],
    },
    {
      disposition: { kind: "rejected", status: 401, severity: "warning" },
      status: 401,
      logs: ["warn"],
    },
    {
      disposition: { kind: "retry", severity: "error" },
      status: 500,
      logs: ["error", "warn"],
    },
    {
      disposition: { kind: "retry", severity: "fatal" },
      status: 500,
      logs: ["fatal", "warn"],
    },
  ] as const)(
    "answers a $disposition.kind refusal with $status and logs $logs",
    async ({ disposition, status, logs }) => {
      const operation = `test.webhook.${disposition.kind}.${status}.${disposition.severity}`;
      const POST = defineWebhookRoute(
        { operation, failureMessage: "Test failed" },
        () =>
          Effect.fail(
            new WebhookRefusal({
              disposition,
              code: "test_code",
              details: { eventId: "event-1" },
              cause: new TestJobError({ message: "private cause" }),
            })
          )
      );

      const response = await POST(webhookRequest());
      const body = await response.text();

      expect(response.status).toBe(status);
      expect(body).toBe(
        '{"error":"Webhook processing failed","code":"test_code"}'
      );
      expect(severities(operation)).toEqual([...logs]);
      const failure = fieldsAt(operation, logs[0]);
      expect(failure).toMatchObject({
        errorCode: "test_code",
        eventId: "event-1",
      });
      expect(failure).toHaveProperty("cause");
      if (disposition.kind === "retry") {
        expect(fieldsAt(operation, "warn")).toEqual({
          errorCode: "test_code",
          eventId: "event-1",
        });
      }
    }
  );

  test("answers a refusal's own public message and detail", async () => {
    const POST = defineWebhookRoute(
      { operation: "test.webhook.detail", failureMessage: "Test failed" },
      () =>
        Effect.fail(
          new WebhookRefusal({
            disposition: { kind: "rejected", status: 401, severity: "warning" },
            publicMessage: "Unauthorized",
            publicDetail: "Missing signature",
          })
        )
    );

    const response = await POST(webhookRequest());

    expect(response.status).toBe(401);
    expect(await response.text()).toBe(
      '{"error":"Unauthorized","message":"Missing signature"}'
    );
  });

  test("logs a logs-only code without answering it", async () => {
    const operation = "test.webhook.logs-only";
    const POST = defineWebhookRoute(
      { operation, failureMessage: "Test failed" },
      () =>
        Effect.fail(
          new WebhookRefusal({
            disposition: { kind: "retry", severity: "error" },
            code: "test_secret_missing",
            codeVisibility: "logs-only",
          })
        )
    );

    const response = await POST(webhookRequest());

    expect(response.status).toBe(500);
    expect(Object.keys(JSON.parse(await response.text()))).toEqual(["error"]);
    expect(fieldsAt(operation, "error")).toMatchObject({
      errorCode: "test_secret_missing",
    });
  });

  test("answers an unclassified failure with the route's failure message", async () => {
    const POST = defineWebhookRoute(
      { operation: "test.webhook.unclassified", failureMessage: "Test failed" },
      () => Effect.fail(new TestJobError({ message: "private cause" }))
    );

    const response = await POST(webhookRequest());
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ error: "Test failed" });
    expect(body).not.toContain("private cause");
    expect(severities("test.webhook.unclassified")).toEqual(["error"]);
  });
});
