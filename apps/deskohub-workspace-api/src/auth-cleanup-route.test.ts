import { afterEach, expect, test } from "bun:test";
import { GoogleIdentityKeys } from "@deskohub/google-oidc";
import {
  AuthCleanupFailure,
  AuthCleanupService,
} from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { authCleanupRoute } from "./auth-cleanup-route";
import { workspaceHttpRouterOptions } from "./http-server";
import { workspaceRoutes } from "./routes";

const path = "/api/cron/workspace/auth-cleanup";
const audience = "https://scheduler-worker.workspace.test";
const invoker = "scheduler-invoker";
const schedulerEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_SCHEDULER_AUDIENCE: audience,
  WORKSPACE_SCHEDULER_INVOKER_EMAIL: invoker,
};

const signer = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"]
);

const base64Url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString("base64url");

const tokenFor = async (claims: Record<string, unknown>) => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: "https://accounts.google.com",
    aud: audience,
    email: invoker,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

const counts = {
  sessions: 3,
  verifications: 2,
  rateLimitRows: 1,
  agentAccessTokens: 0,
  agentRefreshTokens: 0,
  agentClientAssertions: 0,
  agentRefreshReplays: 0,
  orphanedAccounts: 0,
};
const cleanupCalls: Date[] = [];
const cleanup = (fail = false) =>
  Layer.succeed(AuthCleanupService, {
    deleteExpiredRows: ({ now }) => {
      cleanupCalls.push(now);
      return fail
        ? Effect.fail(
            new AuthCleanupFailure({ code: "account.cleanup.unavailable" })
          )
        : Effect.succeed(counts);
    },
  });

const servers: { dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  cleanupCalls.length = 0;
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

const serve = <
  R extends HttpRouter.HttpRouter | HttpRouter.Request<"Error", unknown>,
>(
  routes: Layer.Layer<never, unknown, R>,
  environment: Record<string, string>
) => {
  const server = HttpRouter.toWebHandler(
    routes.pipe(
      Layer.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment)),
          Layer.succeed(GoogleIdentityKeys, async () => signer.publicKey)
        )
      )
    ),
    workspaceHttpRouterOptions
  );
  servers.push(server);
  return server.handler;
};

const call = (
  handler: (request: Request) => Promise<Response>,
  init: RequestInit = {}
) => handler(new Request(`http://localhost${path}`, init));

const bearer = async (claims: Record<string, unknown> = {}) => ({
  authorization: `Bearer ${await tokenFor(claims)}`,
});

test("sweeps rows expired at the run's time for the scheduler invoker", async () => {
  const handler = serve(authCleanupRoute(cleanup()), schedulerEnvironment);
  const before = Date.now();
  const response = await call(handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(counts);
  expect(cleanupCalls).toHaveLength(1);
  expect(cleanupCalls[0]?.getTime()).toBeGreaterThanOrEqual(before);
});

test("rejects requests without a valid scheduler identity before sweeping", async () => {
  const handler = serve(authCleanupRoute(cleanup()), schedulerEnvironment);

  expect((await call(handler)).status).toBe(401);
  expect(
    (await call(handler, { headers: await bearer({ aud: "https://other" }) }))
      .status
  ).toBe(401);
  expect(
    (await call(handler, { headers: await bearer({ email: "other-invoker" }) }))
      .status
  ).toBe(403);
  expect(cleanupCalls).toHaveLength(0);
});

test("rejects every request when the scheduler invoker is not configured", async () => {
  const handler = serve(authCleanupRoute(cleanup()), {
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  });

  expect((await call(handler, { headers: await bearer() })).status).toBe(401);
  expect(cleanupCalls).toHaveLength(0);
});

test("does not serve other methods", async () => {
  const handler = serve(authCleanupRoute(cleanup()), schedulerEnvironment);

  expect(
    (await call(handler, { method: "POST", headers: await bearer() })).status
  ).toBe(404);
  expect(cleanupCalls).toHaveLength(0);
});

test("answers a failed sweep with a bodiless 500", async () => {
  const handler = serve(authCleanupRoute(cleanup(true)), schedulerEnvironment);
  const response = await call(handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
  expect(cleanupCalls).toHaveLength(1);
});

test("mounts the route on the scheduler worker only", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await call(handler)).status).toBe(
      role === "scheduler-worker" ? 401 : 404
    );
  }
});
