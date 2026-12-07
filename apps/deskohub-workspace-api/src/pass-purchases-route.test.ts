import { afterEach, expect, test } from "bun:test";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { Effect, Layer, Option } from "effect";
import { passPurchasesRoute } from "./pass-purchases-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/pass-purchases";
const summary = { paymentsChecked: 1, fulfillmentRetried: 0 };
const runs: { readonly now: Temporal.Instant; readonly limit: number }[] = [];
/** Whether each run could queue the website's cache refresh. */
const invalidations: boolean[] = [];

const reconcile =
  (fail = false) =>
  (input: { readonly now: Temporal.Instant; readonly limit: number }) => {
    runs.push(input);
    return Effect.flatMap(Effect.serviceOption(CacheInvalidation), (cache) => {
      invalidations.push(Option.isSome(cache));
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed(summary);
    });
  };

afterEach(async () => {
  runs.length = 0;
  invalidations.length = 0;
  await disposeServers();
});

test("reconciles pass purchases for the scheduler invoker", async () => {
  const handler = serve(passPurchasesRoute(reconcile()), schedulerEnvironment);
  const before = Temporal.Now.instant();
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.limit).toBe(15);
  expect(
    Temporal.Instant.compare(runs[0]?.now ?? before, before)
  ).toBeGreaterThanOrEqual(0);
  expect(invalidations).toEqual([true]);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(passPurchasesRoute(reconcile()), schedulerEnvironment);

  expect((await call(path, handler)).status).toBe(401);
  expect(
    (
      await call(path, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(runs).toHaveLength(0);
});

test("answers a failed reconciliation with a bodiless 500", async () => {
  const handler = serve(
    passPurchasesRoute(reconcile(true)),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

test("mounts on the scheduler worker only, without provider config", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await call(path, handler)).status).toBe(
      role === "scheduler-worker" ? 401 : 404
    );
  }
});
