import { afterEach, expect, test } from "bun:test";
import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import { Duration, Effect, Layer } from "effect";
import { paymentRefundsRoute } from "./payment-refunds-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/payment-refunds";
type RefundRun = Parameters<
  PaymentRefundService["Service"]["reconcileRefunds"]
>[0];
const runs: RefundRun[] = [];
const summary = { checked: 3, recorded: 1, failed: 0 };

const refunds = (fail = false) =>
  Layer.succeed(PaymentRefundService, {
    reconcileAttempt: () => Effect.die("unused"),
    reconcileReservationRefunds: () => Effect.die("unused"),
    reconcileRefunds: (input) => {
      runs.push(input);
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed(summary);
    },
  });

afterEach(async () => {
  runs.length = 0;
  await disposeServers();
});

test("reconciles refunds within the scheduler deadline's lookup budget", async () => {
  const handler = serve(paymentRefundsRoute(refunds()), schedulerEnvironment);
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.limit).toBe(150);
  expect(Duration.toSeconds(runs[0]?.budget ?? 0)).toBe(240);
  // Production's 5-second Nexi timeout, retried, stays near 21 seconds.
  const worstCase = Duration.toSeconds(runs[0]?.worstCaseLookupDuration ?? 0);
  expect(worstCase).toBeGreaterThan(15);
  expect(worstCase).toBeLessThan(25);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(paymentRefundsRoute(refunds()), schedulerEnvironment);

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
    paymentRefundsRoute(refunds(true)),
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
