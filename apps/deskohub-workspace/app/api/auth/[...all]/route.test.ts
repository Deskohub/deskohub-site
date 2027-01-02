import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  type AnonymousCaller,
  gatewayRequestBodyLimit,
  type HttpExchangeRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import type { WorkspacePreviewBinding } from "@/shared/rpc/workspace-backend-preview.server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const HOST = "workspace.test";
const workspaceLogs = captureWorkspaceLogs();

let handlerOverride:
  | ((request: Request) => Promise<Response> | Response)
  | null = null;

let authModuleLoads = 0;
mock.module("@/features/account/server/auth.server", () => {
  authModuleLoads += 1;
  return {
    auth: {
      handler: (request: Request) => {
        if (!handlerOverride) {
          throw new Error("No auth handler installed for this test");
        }
        return handlerOverride(request);
      },
    },
  };
});

const anonymisedAccounts: string[] = [];
mock.module("@/features/account/backend/person-anonymisation.server", () => ({
  anonymisePerson: ({ accountId }: { readonly accountId: string }) =>
    accountId === "synthetic-unanonymisable-account"
      ? Effect.die(new Error("Synthetic anonymisation failure"))
      : Effect.sync(() => {
          anonymisedAccounts.push(accountId);
        }),
}));

let rpcMode: "local" | "rpc" | "preview-rpc" = "local";
let previewSignInEmail:
  | { readonly recipient: string; readonly text: string }
  | undefined;
let personAnonymisation:
  | { readonly reason: "deleted-account"; readonly accountId: string }
  | undefined;
let backendStatus: number | undefined;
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
            status:
              backendStatus ?? (previewSignInEmail === undefined ? 302 : 200),
            previewSignInEmail,
            personAnonymisation,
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
  test.each(["local", "rpc", "preview-rpc"] as const)(
    "answers anonymous session reads without loading or forwarding auth (%s)",
    async (transport) => {
      rpcMode = transport;
      forwarded = undefined;
      try {
        const response = await callRoute(
          "/get-session?disableRefresh=true",
          "GET",
          {
            headers: {
              cookie:
                "locale=en-US; analytics=declined; hint=better-auth.session_token",
            },
          }
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("null");
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.has("set-cookie")).toBe(false);
        expect(authModuleLoads).toBe(0);
        expect(forwarded).toBeUndefined();
      } finally {
        rpcMode = "local";
      }
    }
  );

  test.each([
    { cookie: "better-auth.session_token=synthetic" },
    { cookie: "better-auth.session_token=" },
    { cookie: "locale=en; __Secure-better-auth.session_token=synthetic" },
    { cookie: "better-auth-session_token=synthetic" },
    { cookie: "better-auth.session_data=synthetic" },
    { cookie: "__Secure-better-auth.session_data.0=synthetic" },
    { cookie: "better-auth.session_token.1=synthetic" },
    {
      "expo-origin": "deskohub://",
      cookie: "__Secure-better-auth.session_token=synthetic",
    },
    { authorization: "Bearer synthetic" },
  ])("forwards possible credentials to Better Auth (%#)", async (headers) => {
    rpcMode = "rpc";
    forwarded = undefined;
    try {
      await callRoute("/get-session", "GET", { headers });
      expect(forwarded?.pathAndQuery).toBe("/api/auth/get-session");
    } finally {
      rpcMode = "local";
    }
  });

  test("keeps the preview origin guard even without credentials", async () => {
    rpcMode = "preview-rpc";
    try {
      const { GET } = await import("./route");
      const response = await GET(
        new Request("https://other.test/api/auth/get-session")
      );
      expect(response.status).toBe(403);
    } finally {
      rpcMode = "local";
    }
  });

  test("leaves session POST requests to Better Auth", async () => {
    rpcMode = "rpc";
    forwarded = undefined;
    try {
      await callRoute("/get-session", "POST");
      expect(forwarded?.method).toBe("POST");
    } finally {
      rpcMode = "local";
    }
  });

  // First, before any local request loads the in-process Better Auth.
  test("loads the in-process Better Auth only for a local request", async () => {
    rpcMode = "rpc";
    try {
      await callRoute("/get-session", "GET", {
        headers: { cookie: "better-auth.session_token=synthetic" },
      });
      expect(authModuleLoads).toBe(0);
    } finally {
      rpcMode = "local";
    }
    handlerOverride = () => cannedResponse({ status: 204 });
    await callRoute("/get-session", "GET", {
      headers: { cookie: "better-auth.session_token=synthetic" },
    });
    expect(authModuleLoads).toBe(1);
  });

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
              "__Secure-better-auth.session_token=synthetic; cc_cookie=synthetic; unrelated=private",
          },
        }
      );
      expect(forwardedCaller?.clientAddress).toEqual(Option.some("192.0.2.35"));
      expect(forwarded?.headers).toContainEqual(["x-deskohub-locale", "cs-CZ"]);
      expect(forwarded?.headers).toContainEqual([
        "cookie",
        "__Secure-better-auth.session_token=synthetic; cc_cookie=synthetic",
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

  describe("a person opening a sign-in link", () => {
    const callback = encodeURIComponent("/de-DE/auth/callback?returnTo=x");
    const openLink = (query: string, accept = "text/html,*/*;q=0.8") =>
      callRoute(`/magic-link/verify?${query}`, "GET", {
        headers: { accept, "accept-language": "de-DE" },
      });
    const problemPage = `https://${HOST}/de-DE/link-problem/sign-in`;

    test.each([
      "callbackURL=%2Fde-DE%2Fauth%2Fcall",
      `callbackURL=${callback}`,
      `callbackURL=${callback}&token=`,
      "token=synthetic",
      "token=synthetic&callbackURL=",
    ])("doesn't verify a link cut off before its end (%#)", async (query) => {
      const verify = mock(() => cannedResponse({ status: 200 }));
      handlerOverride = verify;

      const response = await openLink(query);

      expect(verify).not.toHaveBeenCalled();
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(problemPage);
    });

    const unavailablePage = (reason: string) =>
      `https://${HOST}/de-DE/link-unavailable/${reason}`;

    test.each([
      [400, problemPage],
      [429, unavailablePage("busy")],
      [500, unavailablePage("outage")],
      [503, unavailablePage("outage")],
    ])("shows a page instead of a bare %i", async (answer, page) => {
      handlerOverride = () =>
        cannedResponse({ status: answer, body: "synthetic reason" });
      const response = await openLink(
        `callbackURL=${callback}&token=synthetic`
      );

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(page);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    });

    test("shows a page when verifying crashes", async () => {
      handlerOverride = () => {
        throw new Error("Synthetic verification crash");
      };
      const response = await openLink(
        `callbackURL=${callback}&token=synthetic`
      );
      expect(response.headers.get("location")).toBe(unavailablePage("outage"));
    });

    test.each([
      callback,
      encodeURIComponent("/"),
      encodeURIComponent("/app/auth/web-callback"),
    ])("continues a whole link (%#)", async (callbackURL) => {
      handlerOverride = () =>
        cannedResponse({ status: 302, headers: { location: "/synthetic" } });
      const response = await openLink(
        `token=synthetic&callbackURL=${callbackURL}`
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/synthetic");
    });

    test("explains a failure that would land on the site's start", async () => {
      const cookies = ["first=1; Path=/", "second=2; Path=/"];
      handlerOverride = () => {
        const response = cannedResponse({
          status: 302,
          headers: { location: "/?error=INVALID_TOKEN", "x-synthetic": "kept" },
        });
        for (const cookie of cookies) {
          response.headers.append("set-cookie", cookie);
        }
        return response;
      };
      const response = await openLink("callbackURL=%2F&token=synthetic");
      expect(response.headers.get("location")).toBe(problemPage);
      expect(response.headers.getSetCookie()).toEqual(cookies);
      expect(response.headers.get("x-synthetic")).toBe("kept");
    });

    test("leaves a program's request to Better Auth", async () => {
      handlerOverride = () => cannedResponse({ status: 400, body: "reason" });
      for (const accept of [
        "application/json",
        "application/json,text/html;q=0",
        "application/json,text/html;q=0.1",
      ]) {
        const response = await openLink("token=synthetic", accept);
        expect(response.status).toBe(400);
        expect(await response.text()).toBe("reason");
      }
    });
  });

  test("returns 413 before RPC serialization", async () => {
    rpcMode = "rpc";
    forwarded = undefined;
    try {
      const oversized = await callRoute("/sign-in/magic-link", "POST", {
        body: new Uint8Array(gatewayRequestBodyLimit + 1),
      });
      expect(oversized.status).toBe(413);
      expect(forwarded).toBeUndefined();
    } finally {
      rpcMode = "local";
    }
  });

  test("forwards deletion and anonymises the person of the account the backend deleted", async () => {
    rpcMode = "rpc";
    forwarded = undefined;
    anonymisedAccounts.length = 0;
    try {
      await callRoute("/delete-user", "POST");
      expect(forwarded?.pathAndQuery).toBe("/api/auth/delete-user");
      expect(anonymisedAccounts).toEqual([]);

      personAnonymisation = {
        reason: "deleted-account",
        accountId: "synthetic-deleted-account",
      };
      const deletion = await callRoute("/delete-user", "POST");
      expect(deletion.headers.getSetCookie()).toEqual(forwardedCookies);
      expect(anonymisedAccounts).toEqual(["synthetic-deleted-account"]);

      // The deletion happened, so its response stands.
      personAnonymisation = {
        reason: "deleted-account",
        accountId: "synthetic-unanonymisable-account",
      };
      const unanonymised = await callRoute("/delete-user", "POST");
      expect(unanonymised.status).toBe(302);
      expect(unanonymised.headers.getSetCookie()).toEqual(forwardedCookies);
    } finally {
      rpcMode = "local";
      personAnonymisation = undefined;
    }
  });

  test.each([
    { answer: "a deletion that reports no person", status: 200, missing: 1 },
    { answer: "a refused deletion", status: 400, missing: 0 },
  ])("logs $missing missing anonymisation for $answer", async (backend) => {
    rpcMode = "rpc";
    backendStatus = backend.status;
    workspaceLogs.reset();
    try {
      const response = await callRoute("/delete-user", "POST");
      expect(response.status).toBe(backend.status);
      expect(
        workspaceLogs
          .fields()
          .filter(
            (fields) =>
              "code" in fields &&
              fields.code === "account.deletion.forwarded-anonymisation-missing"
          )
      ).toHaveLength(backend.missing);
    } finally {
      rpcMode = "local";
      backendStatus = undefined;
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
