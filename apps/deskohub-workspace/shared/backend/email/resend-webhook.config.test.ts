import { expect, mock, test } from "bun:test";
import { Effect } from "effect";
import * as envModule from "@/env";

const apiKey = "re_synthetic_api_key";
const webhookSecret = "whsec_synthetic_secret";

mock.module("@/env", () => ({
  ...envModule,
  env: new Proxy(envModule.env, {
    get: (target, key) => {
      if (key === "EMAIL_API_KEY") {
        return apiKey;
      }
      if (key === "RESEND_WEBHOOK_SECRET") {
        return webhookSecret;
      }
      return Reflect.get(target, key);
    },
  }),
}));

const { ResendWebhookConfig, workspaceResendWebhookConfigLayer } = await import(
  "./resend-webhook.config"
);

test("the workspace webhook config reads the Resend API key and webhook secret from env", async () => {
  const config = await Effect.runPromise(
    Effect.provide(
      Effect.service(ResendWebhookConfig),
      workspaceResendWebhookConfigLayer
    )
  );

  expect(config.apiKey).toBe(apiKey);
  expect(config.webhookSecret).toBe(webhookSecret);
});
