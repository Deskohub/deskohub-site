import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Layer } from "effect";
import { workspaceRoutes } from "../routes";
import { call, disposeServers, serve } from "../worker-route.test-utils";
import { emailWebhookRoutes } from "./email-webhook-routes";

const key = Buffer.alloc(24, 42);
const signingSecret = `whsec_${key.toString("base64")}`;
const body =
  '{ "type": "email.delivered", "created_at": "2026-01-01T00:00:00Z", "data": {} }\n';

const environment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  EMAIL_API_KEY: "re_synthetic",
  RESEND_WEBHOOK_SECRET: signingSecret,
  POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: signingSecret,
};

/** Headers signing `signedBody` as Svix (Resend) or Standard Webhooks (PostHog) do. */
const signed = (prefix: "svix" | "webhook", signedBody = body) => {
  const id = "synthetic-webhook";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v1,${createHmac("sha256", key)
    .update(`${id}.${timestamp}.${signedBody}`)
    .digest("base64")}`;
  return {
    [`${prefix}-id`]: id,
    [`${prefix}-timestamp`]: timestamp,
    [`${prefix}-signature`]: signature,
  };
};

const post = (
  path: string,
  headers: Record<string, string>,
  environmentOverrides: Record<string, string> = {},
  requestBody = body
) =>
  call(
    path,
    serve(emailWebhookRoutes(), { ...environment, ...environmentOverrides }),
    { method: "POST", headers, body: requestBody }
  );

afterEach(disposeServers);

test("a signed Resend report is applied and answers a private 200 receipt", async () => {
  const response = await post("/webhooks/resend", signed("svix"));

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({
    status: "ignored",
    reason: "unhandled_email_kind",
  });
});

test("a Resend report whose body differs from the signed one is rejected with 400", async () => {
  const response = await post(
    "/webhooks/resend",
    signed("svix"),
    {},
    body.trim()
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "resend_webhook_verification_failed",
  });
});

test("a Resend report without Svix headers is rejected with 400", async () => {
  const response = await post("/webhooks/resend", {});

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "resend_webhook_headers_missing",
  });
});

test("a Resend report without a configured signing secret answers 500 so Resend retries", async () => {
  const response = await post("/webhooks/resend", signed("svix"), {
    RESEND_WEBHOOK_SECRET: "",
  });

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    code: "resend_webhook_secret_missing",
  });
});

test("a signed PostHog signal polls the pending deliveries before answering 200", async () => {
  const response = await post("/webhooks/posthog", signed("webhook"));

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ status: "not-configured" });
});

test.each([
  ["without signature headers", {}, "posthog_webhook_headers_missing"],
  [
    "with a forged signature",
    signed("webhook", "forged"),
    "posthog_webhook_verification_failed",
  ],
])("a PostHog signal %s is rejected with 401", async (_, headers, code) => {
  const response = await post("/webhooks/posthog", headers);

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code });
});

test("a PostHog signal without a configured signing secret answers 500 and hides the code", async () => {
  const response = await post("/webhooks/posthog", signed("webhook"), {
    POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: "",
  });

  expect(response.status).toBe(500);
  expect(await response.json()).not.toHaveProperty("code");
});

test("only the webhooks role serves the email webhooks", async () => {
  const request = { method: "POST", headers: signed("svix"), body };
  const routesFor = (role: string) =>
    serve(
      workspaceRoutes(() => Layer.empty),
      {
        ...environment,
        WORKSPACE_SERVICE_ROLE: role,
      }
    );

  expect(
    (await call("/webhooks/resend", routesFor("webhooks"), request)).status
  ).toBe(200);
  expect(
    (await call("/webhooks/resend", routesFor("api"), request)).status
  ).toBe(404);
});
