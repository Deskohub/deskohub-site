import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  type AnonymousCaller,
  gatewayRequestBodyLimit,
  type HttpExchangeRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import type { WorkspacePreviewBinding } from "@/shared/rpc/workspace-backend-preview.server";

const HOST = "workspace.test";

let handlerOverride:
  | ((request: Request) => Promise<Response> | Response)
  | null = null;

mock.module("@/features/account/server/auth.server", () => ({
  auth: {
    handler: (request: Request) => {
      if (!handlerOverride) {
        throw new Error("No auth handler installed for this test");
      }
      return handlerOverride(request);
    },
  },
}));

let rpcMode: "local" | "rpc" | "preview-rpc" = "local";
let previewSignInEmail:
  | { readonly recipient: string; readonly text: string }
  | undefined;
let forwarded: typeof HttpExchangeRequest.Type | undefined;
let forwardedCaller: AnonymousCaller | undefined;

const forwardedCookies = [
  "__Secure-better-auth.session_token=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/",
  "__Host-workspace-example=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/",
];

const workspaceBackendPreview = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...workspaceBackendPreview,
  authBackend: Effect.sync(() => ({
    transport: rpcMode,
    publicOrigin: `https://${HOST}`,
  })),
}));

mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  workspaceRpcCaller: () => ({
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.some("192.0.2.250"),
    userAgent: Option.none(),
  }),
  withWorkspaceRpcClient: (
    caller: AnonymousCaller,
    _preview: WorkspacePreviewBinding | undefined,
    run: (client: {
      forward: (
        exchange: typeof HttpExchangeRequest.Type
      ) => Effect.Effect<unknown>;
    }) => unknown
  ) =>
    run({
      forward: (exchange) =>
        Effect.sync(() => {
          forwarded = exchange;
          forwardedCaller = caller;
          return {
            status: previewSignInEmail === undefined ? 302 : 200,
            previewSignInEmail,
            headers: [
              ["location", `https://${HOST}/cs-CZ/account`],
              ...forwardedCookies.map((cookie) => ["set-cookie", cookie]),
            ],
            body: new Uint8Array(),
          };
        }),
    }),
}));

mock.module(
  "@/features/account/backend/auth/auth-gateway-policy.server",
  () => ({
    authGatewayPolicy: () => Effect.succeed([]),
  })
);

let wrapperIpCounter = 0;
const callRoute = async (
  path: string,
  method: "GET" | "POST",
  init: RequestInit = {}
) => {
  const { GET, POST } = await import("./route");
  const handler = method === "GET" ? GET : POST;
  wrapperIpCounter += 1;
  const headers = new Headers({
    origin: `https://${HOST}`,
    "x-vercel-forwarded-for": `192.0.2.${wrapperIpCounter}`,
  });
  new Headers(init.headers).forEach((value, name) => {
    headers.set(name, value);
  });
  return handler(
    new Request(`https://${HOST}/api/auth${path}`, { ...init, headers, method })
  );
};

const cannedResponse = (init: {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}) =>
  new Response(init.body ?? null, {
    status: init.status,
    headers: init.headers,
  });

describe("Better Auth route wrapper", () => {
  test("preserves redirects and Set-Cookie headers while overriding upstream caching", async () => {
    handlerOverride = () =>
      cannedResponse({
        status: 302,
        headers: {
          location: `https://${HOST}/cs-CZ/account`,
          "set-cookie": "session_token=rotated; Path=/; HttpOnly; SameSite=Lax",
          "cache-control": "public, max-age=3600",
        },
      });

    const response = await callRoute("/magic-link/verify?token=x", "GET");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `https://${HOST}/cs-CZ/account`
    );
    expect(response.headers.getSetCookie()).toEqual([
      "session_token=rotated; Path=/; HttpOnly; SameSite=Lax",
    ]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  test("forwards trusted Vercel IP and reconstructs separate host-only cookies in RPC mode", async () => {
    rpcMode = "rpc";
    try {
      const response = await callRoute(
        "/magic-link/verify?token=synthetic",
        "GET",
        {
          headers: {
            "x-vercel-forwarded-for": "192.0.2.35",
            "x-deskohub-locale": "cs-CZ",
            "x-forwarded-for": "192.0.2.36",
            forwarded: "for=192.0.2.37",
            cookie:
              "__Secure-better-auth.session_token=synthetic; unrelated=private",
          },
        }
      );
      expect(forwardedCaller?.clientAddress).toEqual(Option.some("192.0.2.35"));
      expect(forwarded?.headers).toContainEqual(["x-deskohub-locale", "cs-CZ"]);
      expect(forwarded?.headers).toContainEqual([
        "cookie",
        "__Secure-better-auth.session_token=synthetic",
      ]);
      expect(forwarded?.headers.map(([name]) => name)).not.toContain(
        "x-forwarded-for"
      );
      expect(response.headers.getSetCookie()).toEqual(forwardedCookies);
      expect(response.headers.get("location")).toBe(
        `https://${HOST}/cs-CZ/account`
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      rpcMode = "local";
    }
  });

  test("returns 413 before RPC serialization and keeps deletion on the existing auth handler", async () => {
    rpcMode = "rpc";
    forwarded = undefined;
    handlerOverride = () => cannedResponse({ status: 204 });
    try {
      const oversized = await callRoute("/sign-in/magic-link", "POST", {
        body: new Uint8Array(gatewayRequestBodyLimit + 1),
      });
      expect(oversized.status).toBe(413);
      expect(forwarded).toBeUndefined();
      const deletion = await callRoute("/delete-user", "POST");
      expect(deletion.status).toBe(204);
      expect(forwarded).toBeUndefined();
    } finally {
      rpcMode = "local";
    }
  });

  test("consumes synthetic preview delivery at Vercel and never includes it in the browser response", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    previewSignInEmail = {
      recipient: ["delivered+synthetic-sign-in", "deskohub.test"].join("@"),
      text: "Synthetic rendered email",
    };
    try {
      rpcMode = "rpc";
      await callRoute("/sign-in/magic-link", "POST");
      expect(log).not.toHaveBeenCalled();
      rpcMode = "preview-rpc";
      const response = await callRoute("/sign-in/magic-link", "POST");
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("account.magic-link.preview-e2e")
      );
      expect(await response.text()).toBe("");
      expect([...response.headers.values()]).not.toContain(
        previewSignInEmail.text
      );
    } finally {
      rpcMode = "local";
      previewSignInEmail = undefined;
      log.mockRestore();
    }
  });
});
