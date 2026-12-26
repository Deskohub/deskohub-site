import { expect, test } from "bun:test";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { gatewayRequestBodyLimit } from "@deskohub/workspace-rpc";
import { Effect, Exit, Option, Schema } from "effect";
import { requestAnonymisation } from "../backend/requested-person-anonymisation";
import { forwardBetterAuth } from "./forward-better-auth";
import { magicLinkPreviewE2ELogCode } from "./magic-link-policy";
import { reportPreviewAuthDelivery } from "./preview-auth-delivery";

const noReleases = () => Effect.succeed([]);
const publicOrigin = "https://immutable-preview.example.test";
const request = {
  surface: "better-auth",
  method: "POST",
  pathAndQuery: "/api/auth/sign-in/magic-link?state=synthetic",
  headers: [
    ["host", "spoofed.example.test"],
    ["x-deskohub-locale", "cs-CZ"],
    ["x-forwarded-for", "198.51.100.30"],
    ["x-vercel-forwarded-for", "198.51.100.31"],
    [
      "cookie",
      "__Secure-better-auth.session_token=synthetic; unrelated=private",
    ],
  ],
} as const;

test("forwards auth to its configured origin with only trusted address and auth cookies", async () => {
  const location = `${publicOrigin}/auth/complete`;
  const cookies = [
    "__Secure-better-auth.session_token=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/",
    "__Host-workspace-example=synthetic; Secure; HttpOnly; SameSite=Lax; Path=/",
  ];
  const result = await Effect.runPromise(
    forwardBetterAuth(request, {
      publicOrigin,
      clientAddress: Option.some("192.0.2.30"),
      userAgent: Option.some("Synthetic browser"),
      releaseHeaders: noReleases,
      handler: async (forwarded) => {
        expect(forwarded.url).toBe(publicOrigin + request.pathAndQuery);
        expect(forwarded.headers.get("host")).toBeNull();
        expect(forwarded.headers.get("x-deskohub-locale")).toBe("cs-CZ");
        expect(forwarded.headers.get("x-forwarded-for")).toBeNull();
        expect(forwarded.headers.get("x-vercel-forwarded-for")).toBe(
          "192.0.2.30"
        );
        expect(forwarded.headers.get("user-agent")).toBe("Synthetic browser");
        expect(forwarded.headers.get("cookie")).toBe(
          "__Secure-better-auth.session_token=synthetic"
        );
        const headers = new Headers({ location });
        for (const cookie of cookies) headers.append("set-cookie", cookie);
        return new Response(null, { status: 302, headers });
      },
    })
  );

  expect(result.status).toBe(302);
  expect(result).not.toHaveProperty("personAnonymisation");
  expect(result.headers).toEqual([
    ["location", location],
    ...cookies.map((cookie) => ["set-cookie", cookie] as const),
  ]);
});

const neverDispatch = {
  publicOrigin,
  releaseHeaders: noReleases,
  clientAddress: Option.none(),
  userAgent: Option.none(),
  handler: async () => {
    throw new Error("Rejected request was dispatched");
  },
};

test("lets the backend's release decisions overrule headers the exchange carries", async () => {
  const received: (string | null)[] = [];
  const forward = (releases: readonly (readonly [string, string])[]) =>
    Effect.runPromise(
      forwardBetterAuth(
        {
          ...request,
          headers: [["x-deskohub-passkey-release", "open"]],
        },
        {
          ...neverDispatch,
          releaseHeaders: (pathname) => {
            expect(pathname).toBe("/api/auth/sign-in/magic-link");
            return Effect.succeed(releases);
          },
          handler: async (forwarded) => {
            received.push(forwarded.headers.get("x-deskohub-passkey-release"));
            return new Response("{}");
          },
        }
      )
    );
  await forward([]);
  await forward([["x-deskohub-passkey-release", "decided"]]);
  expect(received).toEqual([null, "decided"]);
});

test("rejects an oversized body before constructing the auth request", async () => {
  const result = await Effect.runPromise(
    forwardBetterAuth(
      { ...request, body: new Uint8Array(gatewayRequestBodyLimit + 1) },
      neverDispatch
    )
  );
  expect(result.status).toBe(413);
});

test("rejects unsupported surfaces and attempts to select another origin", async () => {
  for (const candidate of [
    { ...request, surface: "customer-api" },
    { ...request, pathAndQuery: "//other.example.test/api/auth/get-session" },
    { ...request, pathAndQuery: "/api/auth/../customer/protected" },
  ] as const) {
    const rejection = await Effect.runPromise(
      Effect.flip(forwardBetterAuth(candidate, neverDispatch))
    );
    expect(rejection._tag).toBe("GatewaySurfaceRejected");
  }
});

test("carries authorized synthetic delivery as private RPC data isolated per request", async () => {
  const report = {
    code: magicLinkPreviewE2ELogCode,
    message: "Synthetic delivery",
    recipient: ["delivered+synthetic-sign-in", "deskohub.test"].join("@"),
    text: "Synthetic rendered email",
  } as const;
  const [sent, ordinary] = await Promise.all([
    Effect.runPromise(
      forwardBetterAuth(request, {
        ...neverDispatch,
        handler: async () => {
          await Promise.resolve();
          reportPreviewAuthDelivery(report);
          return new Response("{}");
        },
      })
    ),
    Effect.runPromise(
      forwardBetterAuth(request, {
        ...neverDispatch,
        handler: async () => new Response("{}"),
      })
    ),
  ]);
  expect(sent.previewSignInEmail).toEqual({
    recipient: report.recipient,
    text: report.text,
  });
  expect(new TextDecoder().decode(sent.body)).toBe("{}");
  expect(sent.headers.map(([, value]) => value)).not.toContain(report.text);
  expect(ordinary.previewSignInEmail).toBeUndefined();
});

test("forwards discovery only by exact path with GET or HEAD", async () => {
  const forward = (method: "GET" | "HEAD" | "POST", pathAndQuery: string) =>
    Effect.runPromiseExit(
      forwardBetterAuth(
        { surface: "better-auth", method, pathAndQuery, headers: [] },
        {
          publicOrigin,
          clientAddress: Option.none(),
          userAgent: Option.none(),
          releaseHeaders: noReleases,
          handler: async () => new Response("{}"),
        }
      )
    );
  const discovery = "/.well-known/oauth-protected-resource";
  expect(Exit.isSuccess(await forward("GET", discovery))).toBe(true);
  expect(Exit.isSuccess(await forward("HEAD", discovery))).toBe(true);
  expect(Exit.isFailure(await forward("POST", discovery))).toBe(true);
  expect(Exit.isFailure(await forward("GET", `${discovery}/extra`))).toBe(true);
});

const deletedAccountId = Schema.decodeSync(customerAccountIdSchema)(
  "synthetic-deleted-account"
);

const forwardDeletion = (status: number, tombstoned: boolean) =>
  Effect.runPromise(
    forwardBetterAuth(
      { ...request, pathAndQuery: "/api/auth/delete-user", headers: [] },
      {
        publicOrigin,
        clientAddress: Option.none(),
        userAgent: Option.none(),
        releaseHeaders: noReleases,
        // The deletion hook runs in its own Effect run inside the handler.
        handler: async () => {
          await Effect.runPromise(
            Effect.sleep("1 millis").pipe(
              Effect.andThen(
                tombstoned
                  ? requestAnonymisation({
                      reason: "deleted-account",
                      accountId: deletedAccountId,
                    })
                  : Effect.void
              )
            )
          );
          return Response.json({ success: status === 200 }, { status });
        },
      }
    )
  );

test("requests anonymisation of an account the deletion hook tombstoned, whatever Better Auth answers", async () => {
  for (const status of [200, 500]) {
    const deleted = await forwardDeletion(status, true);
    expect(deleted.personAnonymisation).toEqual({
      reason: "deleted-account",
      accountId: deletedAccountId,
    });
  }
});

test("requests no anonymisation when the deletion hook tombstoned nothing", async () => {
  const refused = await forwardDeletion(400, false);
  expect(refused).not.toHaveProperty("personAnonymisation");
});
