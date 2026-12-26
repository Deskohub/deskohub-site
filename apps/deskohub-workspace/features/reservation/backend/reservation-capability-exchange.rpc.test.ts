import "@/shared/testing/workspace-test-env";

import { afterAll, expect, mock, test } from "bun:test";
import {
  CallerContextLive,
  CapabilityRpcHandlers,
} from "@deskohub/workspace-backend";
import { createReservationAccessToken } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import {
  CapabilitiesRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcServer } from "effect/rpc";
import { NextRequest } from "next/server";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  getReservationAccessCookieName,
  openReservationAccessCookie,
} from "./reservation-access-cookie";

mock.module("@vercel/oidc", () => ({
  getVercelOidcToken: async () => "synthetic-vercel-identity",
}));

const { proxy } = await import("@/proxy");

const apiOrigin = "https://workspace-capability-api.test";
const rpcServer = HttpRouter.toWebHandler(
  RpcServer.layerHttp({
    group: CapabilitiesRpcs,
    path: "/rpc",
    protocol: "http",
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        CallerContextLive,
        CapabilityRpcHandlers,
        WorkspaceRpcSerialization,
        HttpServer.layerServices
      )
    )
  ),
  { disableLogger: true }
);
afterAll(() => rpcServer.dispose());

test("posts an invoice link to the backend and redirects with its access cookie", async () => {
  const settings = {
    WORKSPACE_CAPABILITIES_TRANSPORT: "rpc",
    WORKSPACE_API_ORIGIN: apiOrigin,
    WORKSPACE_GCP_PROJECT_NUMBER: "123456789",
    WORKSPACE_WIF_POOL: "workspace-vercel",
    WORKSPACE_WIF_PROVIDER: "vercel",
    WORKSPACE_FRONTEND_SERVICE_ACCOUNT: [
      "workspace-frontend",
      "example-sandbox.iam.gserviceaccount.com",
    ].join("@"),
  };
  const previous = Object.entries(settings).map(
    ([key]) => [key, process.env[key]] as const
  );
  Object.assign(process.env, settings);
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      switch (new URL(request.url).origin) {
        case "https://sts.googleapis.com":
          return Response.json({
            access_token: "synthetic-federated-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
        case "https://iamcredentials.googleapis.com":
          return Response.json({
            token: `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.c2ln`,
          });
        case apiOrigin:
          requests.push(request.clone());
          return rpcServer.handler(request);
        default:
          throw new Error("Unexpected HTTP origin");
      }
    },
    { preconnect: originalFetch.preconnect }
  );

  try {
    const locale = "en-US";
    const orderId = workspaceReservationIdSchema.make(
      "synthetic-invoice-order"
    );
    const token = Effect.runSync(
      createReservationAccessToken({ orderId, locale })
    );
    const invoiceUrl = `https://workspace.example/${locale}/reservation/invoice/${orderId}`;
    const response = await proxy(
      new NextRequest(
        `${invoiceUrl}?accessToken=${token}&x-vercel-protection-bypass=synthetic-bypass`
      )
    );

    expect(requests).toHaveLength(1);
    const [rpcRequest] = requests;
    expect(rpcRequest?.method).toBe("POST");
    expect(rpcRequest?.url).toBe(`${apiOrigin}/rpc`);
    expect(await rpcRequest?.text()).toContain(token);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(invoiceUrl);
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    const cookie = response.cookies.get(
      getReservationAccessCookieName(orderId)
    );
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 400 * 24 * 60 * 60,
    });
    expect(
      Effect.runSync(
        openReservationAccessCookie({ orderId, value: cookie?.value ?? "" })
      )
    ).toMatchObject({
      orderId,
      locale,
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
