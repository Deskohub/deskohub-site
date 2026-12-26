import "@/shared/testing/workspace-test-env";
import "@/shared/testing/deployment-config.test-utils";

import { expect, mock, test } from "bun:test";
import {
  MockPaymentWebhookRefused,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  resetDeploymentConfig,
  setDeploymentConfig,
} from "@/shared/testing/deployment-config.test-utils";

const preview = await import("@/shared/rpc/workspace-backend-preview.server");
const rpc = await import("@/shared/rpc/workspace-rpc-client.server");
const revalidateTag = mock(
  (_tag: string, _profile: { readonly expire: number }) => undefined
);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, revalidateTag }));
const processMockPaymentWebhook = mock(
  (): Effect.Effect<unknown, unknown> =>
    Effect.fail(
      new MockPaymentWebhookRefused({
        failure: "unsupported_order_kind",
        analytics: [],
      })
    )
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  checkoutBackend: Effect.succeed({ transport: "rpc", preview: undefined }),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpc,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpc.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpc.withWorkspaceRpcClient>[1],
    run: (client: {
      processMockPaymentWebhook: typeof processMockPaymentWebhook;
    }) => unknown
  ) => run({ processMockPaymentWebhook }),
}));
const { POST } = await import("./route");

test.each([
  { VERCEL_ENV: "development", WORKSPACE_PAYMENT_PROVIDER: "nexi" },
  { VERCEL_ENV: "production", WORKSPACE_PAYMENT_PROVIDER: "nexi" },
  { VERCEL_ENV: "production", WORKSPACE_PAYMENT_PROVIDER: "mock" },
  { VERCEL_ENV: "production", WORKSPACE_PAYMENT_PROVIDER: "fallback" },
  { VERCEL_ENV: "preview", WORKSPACE_PAYMENT_PROVIDER: "nexi" },
] as const)(
  "returns 404 before reading the body when mock payments are disabled",
  async (mode) => {
    setDeploymentConfig({
      ...mode,
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-test-protection",
    });
    try {
      const json = mock(() =>
        Promise.reject(new Error("Body must remain unread."))
      );
      const request = Object.assign(
        new Request(
          "https://workspace.example.test/api/preview-payments/mock-payment",
          {
            method: "POST",
            body: "{",
          }
        ),
        { json }
      );

      expect((await POST(request)).status).toBe(404);
      expect(json).not.toHaveBeenCalled();
    } finally {
      resetDeploymentConfig();
    }
  }
);

test("returns a retryable refusal without falling back from RPC settlement", async () => {
  setDeploymentConfig({
    VERCEL_ENV: "preview",
    WORKSPACE_PAYMENT_PROVIDER: "mock",
    VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-test-protection",
  });
  try {
    const response = await POST(
      new Request(
        "https://workspace.example.test/api/preview-payments/mock-payment",
        {
          method: "POST",
          body: JSON.stringify({ eventId: "synthetic-mock-event" }),
        }
      )
    );
    expect(processMockPaymentWebhook).toHaveBeenCalledTimes(1);
    expect(revalidateTag).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "mock_webhook_unsupported_order_kind",
    });
  } finally {
    resetDeploymentConfig();
  }
});

test("expires the settled payment's cache tags at once", async () => {
  setDeploymentConfig({
    VERCEL_ENV: "preview",
    WORKSPACE_PAYMENT_PROVIDER: "mock",
    VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-test-protection",
  });
  processMockPaymentWebhook.mockImplementationOnce(() =>
    Effect.succeed({
      result: {
        result: {
          status: "accepted",
          eventId: "synthetic-mock-event",
          orderId: "72823c14-d2de-4a19-94ec-8b70ad590242",
        },
        analytics: [],
      },
      invalidated: [
        workspaceCacheTags.reservations,
        workspaceCacheTags.reservationRecords,
      ],
    })
  );
  try {
    const response = await POST(
      new Request(
        "https://workspace.example.test/api/preview-payments/mock-payment",
        {
          method: "POST",
          body: JSON.stringify({ eventId: "synthetic-mock-event" }),
        }
      )
    );
    expect(response.status).toBe(200);
    expect(revalidateTag.mock.calls).toEqual([
      [workspaceCacheTags.reservations, { expire: 0 }],
      [workspaceCacheTags.reservationRecords, { expire: 0 }],
    ]);
  } finally {
    resetDeploymentConfig();
  }
});
