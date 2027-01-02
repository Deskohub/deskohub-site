import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  EmailWebhookRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { EmailWebhookRpcHandlers } from "./email-webhook-handlers";
import { StandaloneBackendHost } from "./standalone-backend-host";
import { CallerContextLive } from "./workspace-rpc-handlers";

test("email webhook RPCs verify raw bodies before accessing delivery providers", async () => {
  const key = Buffer.alloc(24, 42);
  const signingSecret = `whsec_${key.toString("base64")}`;
  const body =
    '{ "type": "email.delivered", "created_at": "2026-01-01T00:00:00Z", "data": {} }\n';
  const id = "synthetic-webhook";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v1,${createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64")}`;

  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(EmailWebhookRpcs);
      const request = { id, timestamp, signature, body };
      const ignored = yield* client["EmailWebhooks.receiveResend"](request);
      const acceptedPostHog =
        yield* client["EmailWebhooks.receivePostHog"](request);
      const resend = yield* Effect.flip(
        client["EmailWebhooks.receiveResend"]({ ...request, body: body.trim() })
      );
      const posthog = yield* Effect.flip(
        client["EmailWebhooks.receivePostHog"]({
          ...request,
          body: body.trim(),
        })
      );
      const unreadable = yield* Effect.flip(
        client["EmailWebhooks.receivePostHog"]({ ...request, body: null })
      );
      return { ignored, acceptedPostHog, resend, posthog, unreadable };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          EmailWebhookRpcHandlers.pipe(Layer.provide(StandaloneBackendHost)),
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        )
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          WORKSPACE_DEPLOYMENT_STAGE: "development",
          EMAIL_API_KEY: "re_synthetic",
          RESEND_WEBHOOK_SECRET: signingSecret,
          POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: signingSecret,
        })
      )
    )
  );

  expect(results.ignored).toEqual({
    status: "ignored",
    reason: "unhandled_email_kind",
  });
  expect(results.acceptedPostHog).toEqual({ status: "not-configured" });
  expect(results.resend).toMatchObject({
    status: 400,
    code: "resend_webhook_verification_failed",
  });
  expect(results.posthog).toMatchObject({
    status: 401,
    code: "posthog_webhook_verification_failed",
  });
  expect(results.unreadable).toMatchObject({
    status: 500,
    code: "posthog_webhook_body_unreadable",
  });
});
