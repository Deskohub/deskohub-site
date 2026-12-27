import { afterEach, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { latePaymentsRoute } from "./late-payments-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/late-payments";
const summary = {
  unreportedPayments: { count: 1, failed: 0 },
  stalledRecoveries: { count: 2, failed: 0 },
  lateTransferPolls: { count: 0, failed: 0 },
};
const runs: Temporal.Instant[] = [];
type Run = NonNullable<Parameters<typeof latePaymentsRoute>[0]>;
const run =
  (fail = false): Run =>
  ({ now }) =>
    Effect.suspend(() => {
      runs.push(now);
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed(summary);
    });

afterEach(async () => {
  runs.length = 0;
  await disposeServers();
});

test("reconciles late payments for the scheduler invoker only", async () => {
  const handler = serve(latePaymentsRoute(run()), schedulerEnvironment);

  expect((await call(path, handler)).status).toBe(401);
  expect(
    (
      await call(path, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(runs).toHaveLength(0);

  const response = await call(path, handler, { headers: await bearer() });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toHaveLength(1);
});

test("answers a failed run with a bodiless 500", async () => {
  const handler = serve(latePaymentsRoute(run(true)), schedulerEnvironment);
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
