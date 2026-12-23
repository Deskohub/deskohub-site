import { afterEach, expect, test } from "bun:test";
import {
  AuthCleanupFailure,
  AuthCleanupService,
} from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import {
  MarketingConsentLedger,
  MarketingConsentUnavailable,
} from "@deskohub/workspace-backend/features/legal/backend/marketing-consent-ledger";
import { Effect, Layer } from "effect";
import { authCleanupRoute } from "./auth-cleanup-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call as callRoute,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/auth-cleanup";

const counts = {
  sessions: 3,
  verifications: 2,
  rateLimitRows: 1,
  agentAccessTokens: 0,
  agentRefreshTokens: 0,
  agentClientAssertions: 0,
  agentRefreshReplays: 0,
  orphanedAccounts: 0,
  unusedGiftLogins: 0,
};
const cleanupCalls: Date[] = [];
let consentSweeps = 0;
const cleanup = (fail?: "auth" | "consents") =>
  Layer.mergeAll(
    Layer.succeed(AuthCleanupService, {
      deleteExpiredRows: ({ now }) => {
        cleanupCalls.push(now);
        return fail === "auth"
          ? Effect.fail(
              new AuthCleanupFailure({ code: "account.cleanup.unavailable" })
            )
          : Effect.succeed(counts);
      },
    }),
    Layer.mock(MarketingConsentLedger, {
      deleteExpiredReplaced: Effect.suspend(() => {
        consentSweeps += 1;
        return fail === "consents"
          ? Effect.fail(
              new MarketingConsentUnavailable({ cause: "synthetic failure" })
            )
          : Effect.succeed(4);
      }),
    })
  );

afterEach(async () => {
  cleanupCalls.length = 0;
  consentSweeps = 0;
  await disposeServers();
});

const call = (
  handler: (request: Request) => Promise<Response>,
  init: RequestInit = {}
) => callRoute(path, handler, init);

test("sweeps rows expired at the run's time for the scheduler invoker", async () => {
  const handler = serve(authCleanupRoute(cleanup()), schedulerEnvironment);
  const before = Date.now();
  const response = await call(handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ...counts,
    replacedMarketingConsents: 4,
  });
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
  expect(consentSweeps).toBe(0);
});

test("rejects every request when the scheduler invoker is not configured", async () => {
  const handler = serve(authCleanupRoute(cleanup()), {
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  });

  expect((await call(handler, { headers: await bearer() })).status).toBe(401);
  expect(cleanupCalls).toHaveLength(0);
  expect(consentSweeps).toBe(0);
});

test("does not serve other methods", async () => {
  const handler = serve(authCleanupRoute(cleanup()), schedulerEnvironment);

  expect(
    (await call(handler, { method: "POST", headers: await bearer() })).status
  ).toBe(404);
  expect(cleanupCalls).toHaveLength(0);
  expect(consentSweeps).toBe(0);
});

test.each(["auth", "consents"] as const)(
  "runs both sweeps and answers a bodiless 500 when the %s sweep fails",
  async (sweep) => {
    const handler = serve(
      authCleanupRoute(cleanup(sweep)),
      schedulerEnvironment
    );
    const response = await call(handler, { headers: await bearer() });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
    expect(cleanupCalls).toHaveLength(1);
    expect(consentSweeps).toBe(1);
  }
);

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
