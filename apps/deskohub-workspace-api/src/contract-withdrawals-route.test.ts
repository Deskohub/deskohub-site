import { afterEach, expect, test } from "bun:test";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { Effect, Layer, Option } from "effect";
import { contractWithdrawalsRoute } from "./contract-withdrawals-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/contract-withdrawals";
const summary = { claimed: 2, settled: 1, failed: 1 };
const runs: { readonly limit: number }[] = [];
/** Whether each run could queue the website's cache refresh. */
const invalidations: boolean[] = [];

const withdrawals = (fail = false) =>
  Layer.mock(WithdrawalService, {
    settleDue: (input) => {
      runs.push(input);
      return Effect.flatMap(
        Effect.serviceOption(CacheInvalidation),
        (cache) => {
          invalidations.push(Option.isSome(cache));
          return fail
            ? Effect.die("database unavailable")
            : Effect.succeed(summary);
        }
      );
    },
  });

afterEach(async () => {
  runs.length = 0;
  invalidations.length = 0;
  await disposeServers();
});

test("settles due withdrawals for the scheduler invoker", async () => {
  const handler = serve(
    contractWithdrawalsRoute(withdrawals()),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toEqual([{ limit: 25 }]);
  expect(invalidations).toEqual([true]);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(
    contractWithdrawalsRoute(withdrawals()),
    schedulerEnvironment
  );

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

test("answers a failed settlement with a bodiless 500", async () => {
  const handler = serve(
    contractWithdrawalsRoute(withdrawals(true)),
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
