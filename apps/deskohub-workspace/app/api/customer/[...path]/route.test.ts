import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { WorkspaceCustomerApi } from "@deskohub/workspace-customer-api";
import { HttpApi } from "effect/http-api";

mock.module("@/features/customer-api/customer-api.server", () => ({
  handleWorkspaceCustomerApiRequest: async (request: Request) =>
    Response.json({
      method: request.method,
      disconnected: request.signal.aborted,
    }),
}));

mock.module("@/shared/backend/mobile-client-compatibility.server", () => ({
  mobileCompatibilityResponse: (request: Request) =>
    request.headers.get("x-deskohub-app-version") === "1/0"
      ? Response.json(
          {
            _tag: "UpgradeRequired",
            minSupportedVersionCode: 2,
            minSupportedJsApiVersion: 0,
            reason: "native",
          },
          { status: 426 }
        )
      : undefined,
}));

test("lets the customer API handler decide what a disconnect stops for every contract method", async () => {
  const handlers = new Map(Object.entries(await import("./route")));
  const methods = new Set<string>();
  HttpApi.reflect(WorkspaceCustomerApi, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint }) => {
      methods.add(endpoint.method);
    },
  });

  expect(methods.size).toBeGreaterThan(0);
  for (const method of methods) {
    const handler = handlers.get(method);
    if (!handler) throw new Error(`Missing customer API ${method} handler`);

    const request = new Request("https://deskohub.test/api/customer", {
      method,
      signal: AbortSignal.abort(),
    });
    const response = await handler(request);
    expect(await response.json()).toEqual({ method, disconnected: true });
  }
});

test("returns an upgrade response before invoking the customer API handler", async () => {
  const { GET } = await import("./route");
  const response = await GET(
    new Request("https://deskohub.test/api/customer/account", {
      headers: { "x-deskohub-app-version": "1/0" },
    })
  );

  expect(response.status).toBe(426);
  expect(await response.json()).toMatchObject({
    _tag: "UpgradeRequired",
    minSupportedVersionCode: 2,
    reason: "native",
  });
});

test("leaves requests without an app version header compatible", async () => {
  const { GET } = await import("./route");
  const response = await GET(
    new Request("https://deskohub.test/api/customer/account")
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ method: "GET" });
});
