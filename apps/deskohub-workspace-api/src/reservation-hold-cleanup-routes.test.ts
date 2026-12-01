import { afterEach, expect, test } from "bun:test";
import { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { HoldCancellationInProgress } from "@deskohub/workspace-backend/features/checkout/backend/holds/unpaid-hold-release.service";
import { Effect, Layer } from "effect";
import {
  reservationHoldCleanupRoute,
  reservationHoldsRoute,
} from "./reservation-hold-cleanup-routes";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const cronPath = "/api/cron/workspace/reservation-holds";
const queuePath = "/api/queues/workspace/reservation-hold-cleanup";
const counts = { cancelled: 2, skipped: 1, failed: 0 };

/** The test invoker's identity, configured as the tasks invoker. */
const tasksEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_TASKS_AUDIENCE: schedulerEnvironment.WORKSPACE_SCHEDULER_AUDIENCE,
  WORKSPACE_TASKS_INVOKER_EMAIL:
    schedulerEnvironment.WORKSPACE_SCHEDULER_INVOKER_EMAIL,
};

const sweeps: { now: Temporal.Instant; limit: number }[] = [];
const cancellations: { orderId: string }[] = [];

const cleanup = (outcome: "cancelled" | "in-progress" | "fail" = "cancelled") =>
  Layer.succeed(ReservationHoldCleanupService, {
    sweepExpiredHolds: (input) => {
      sweeps.push(input);
      return outcome === "fail"
        ? Effect.die("database unavailable")
        : Effect.succeed(counts);
    },
    cancelOrderHold: (input) => {
      cancellations.push({ orderId: input.orderId });
      if (outcome === "fail") return Effect.die("database unavailable");
      return Effect.succeed(
        outcome === "in-progress"
          ? new HoldCancellationInProgress({
              staleAt: Temporal.Now.instant().add({ minutes: 5 }),
            })
          : "cancelled"
      );
    },
  });

const message = (holdExpiresAt = Temporal.Now.instant()) =>
  JSON.stringify({
    schemaVersion: 1,
    orderId: "reservation-1",
    reservationHoldExpiresAtIso: holdExpiresAt.toString(),
    cleanupDeadlineIso: holdExpiresAt.add({ hours: 1 }).toString(),
  });

const deliver = async (
  layer: Layer.Layer<ReservationHoldCleanupService>,
  body: string
) =>
  call(
    queuePath,
    serve(reservationHoldCleanupRoute(false, layer), tasksEnvironment),
    {
      method: "POST",
      headers: { ...(await bearer()), "x-cloudtasks-taskname": "task-1" },
      body,
    }
  );

afterEach(async () => {
  sweeps.length = 0;
  cancellations.length = 0;
  await disposeServers();
});

test("sweeps expired holds for the scheduler invoker", async () => {
  const handler = serve(reservationHoldsRoute(cleanup()), schedulerEnvironment);
  const before = Temporal.Now.instant();
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(counts);
  expect(sweeps).toHaveLength(1);
  expect(sweeps[0]?.limit).toBe(25);
  expect(
    Temporal.Instant.compare(sweeps[0]?.now ?? before, before)
  ).toBeGreaterThanOrEqual(0);
});

test("rejects a sweep without the scheduler invoker's identity", async () => {
  const handler = serve(reservationHoldsRoute(cleanup()), schedulerEnvironment);

  expect((await call(cronPath, handler)).status).toBe(401);
  expect(
    (
      await call(cronPath, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(sweeps).toHaveLength(0);
});

test("answers a failed sweep with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    reservationHoldsRoute(cleanup("fail")),
    schedulerEnvironment
  );
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

test("cleans up the hold a task names", async () => {
  const response = await deliver(cleanup(), message());

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "handled" });
  expect(cancellations).toEqual([{ orderId: "reservation-1" }]);
});

test("acknowledges an undecodable task without cleanup", async () => {
  for (const body of ["not json", JSON.stringify({ schemaVersion: 2 })]) {
    const response = await deliver(cleanup(), body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "invalid" });
  }
  expect(cancellations).toHaveLength(0);
});

test("retries a task whose cleanup is deferred or fails", async () => {
  expect((await deliver(cleanup("in-progress"), message())).status).toBe(500);
  expect((await deliver(cleanup("fail"), message())).status).toBe(500);
  expect(cancellations).toHaveLength(2);
});

test("rejects a task without the tasks invoker's identity", async () => {
  const handler = serve(
    reservationHoldCleanupRoute(false, cleanup()),
    tasksEnvironment
  );
  const response = await call(queuePath, handler, {
    method: "POST",
    body: message(),
  });

  expect(response.status).toBe(401);
  expect(cancellations).toHaveLength(0);
});

test("mounts the sweep on the scheduler worker and the task on the tasks worker, without provider config", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await call(cronPath, handler)).status).toBe(
      role === "scheduler-worker" ? 401 : 404
    );
    expect(
      (await call(queuePath, handler, { method: "POST", body: message() }))
        .status
    ).toBe(role === "tasks-worker" ? 401 : 404);
  }
});
