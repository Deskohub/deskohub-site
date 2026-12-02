import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { EmailWebhookRefused } from "@deskohub/workspace-rpc";
import { Effect } from "effect";

mock.module("server-only", () => ({}));

const preview = await import("@/shared/rpc/workspace-backend-preview.server");
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  emailWebhooksBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const rpc = await import("@/shared/rpc/workspace-rpc-client.server");
type Client = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
const receiveResend = mock((_payload: Parameters<Client["receiveResend"]>[0]) =>
  Effect.succeed({ status: "processed" as const })
);
const receivePostHog = mock(
  (_payload: Parameters<Client["receivePostHog"]>[0]) =>
    Effect.fail(
      new EmailWebhookRefused({
        status: 500,
        code: "posthog_webhook_secret_missing",
        logsOnly: true,
      })
    )
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpc,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpc.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpc.withWorkspaceRpcClient>[1],
    run: (client: Pick<Client, "receiveResend" | "receivePostHog">) => unknown
  ) => run({ receiveResend, receivePostHog }),
}));

const { POST: resend } = await import("./resend/route");
const { POST: posthog } = await import("./posthog/route");

test("Resend forwards the signed request body without parsing it", async () => {
  const body = '{ "data": {} }\n';
  const response = await resend(
    new Request("https://deskohub.test/api/webhooks/resend", {
      method: "POST",
      headers: {
        "svix-id": "synthetic-resend",
        "svix-timestamp": "123",
        "svix-signature": "v1,synthetic",
      },
      body,
    })
  );
  expect(receiveResend).toHaveBeenCalledWith({
    id: "synthetic-resend",
    timestamp: "123",
    signature: "v1,synthetic",
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "processed" });
});

test("PostHog hides the backend's signing configuration refusal code", async () => {
  const body = "signed signal\n";
  const response = await posthog(
    new Request("https://deskohub.test/api/webhooks/posthog", {
      method: "POST",
      headers: {
        "webhook-id": "synthetic-posthog",
        "webhook-timestamp": "456",
        "webhook-signature": "v1,synthetic",
      },
      body,
    })
  );
  expect(receivePostHog).toHaveBeenCalledWith({
    id: "synthetic-posthog",
    timestamp: "456",
    signature: "v1,synthetic",
    body,
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Webhook processing failed" });
});
