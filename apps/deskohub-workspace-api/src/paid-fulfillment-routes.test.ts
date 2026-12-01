import { afterEach, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import {
  paidFulfillmentQueueRoute,
  paidFulfillmentReconciliationRoute,
} from "./paid-fulfillment-routes";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const cronPath = "/api/cron/workspace/paid-fulfillment";
const queuePath = "/api/queues/workspace/paid-fulfillment";
const tasksAudience = "https://tasks-worker.workspace.test";
const tasksInvoker = "tasks-invoker";
const tasksEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_TASKS_AUDIENCE: tasksAudience,
  WORKSPACE_TASKS_INVOKER_EMAIL: tasksInvoker,
};
const tasksBearer = () => bearer({ aud: tasksAudience, email: tasksInvoker });
const orderId = "00000000-0000-4000-8000-000000000001";
const summary = { attempted: 1, failed: 0 };

const runs: { now: Temporal.Instant; limit: number }[] = [];
const messages: { orderId: string }[] = [];

const reconcile =
  (fail = false) =>
  (input: { readonly now: Temporal.Instant; readonly limit: number }) => {
    runs.push(input);
    return fail ? Effect.die("database unavailable") : Effect.succeed(summary);
  };

const fulfill =
  (fail = false) =>
  (message: { readonly orderId: string }) => {
    messages.push(message);
    return fail
      ? Effect.fail("fulfillment unavailable")
      : Effect.succeed("fulfillment_settled" as const);
  };

const deliver = async (
  handler: (request: Request) => Promise<Response>,
  body: string
) =>
  call(queuePath, handler, {
    method: "POST",
    headers: {
      ...(await tasksBearer()),
      "x-cloudtasks-taskname": "paid-fulfillment-1",
    },
    body,
  });

afterEach(async () => {
  runs.length = 0;
  messages.length = 0;
  await disposeServers();
});

test("reconciles stalled paid fulfillments for the scheduler invoker", async () => {
  const handler = serve(
    paidFulfillmentReconciliationRoute(reconcile()),
    schedulerEnvironment
  );
  const before = Temporal.Now.instant();
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(runs).toHaveLength(1);
  expect(runs[0]?.limit).toBe(25);
  expect(
    Temporal.Instant.compare(runs[0]?.now ?? before, before)
  ).toBeGreaterThanOrEqual(0);
});

test("rejects reconciliation without the scheduler invoker's identity", async () => {
  const handler = serve(
    paidFulfillmentReconciliationRoute(reconcile()),
    schedulerEnvironment
  );

  expect((await call(cronPath, handler)).status).toBe(401);
  expect(
    (
      await call(cronPath, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(runs).toHaveLength(0);
});

test("answers a failed reconciliation with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    paidFulfillmentReconciliationRoute(reconcile(true)),
    schedulerEnvironment
  );
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

test("fulfills the order a paid-fulfillment task names", async () => {
  const handler = serve(
    paidFulfillmentQueueRoute(false, fulfill()),
    tasksEnvironment
  );
  const response = await deliver(handler, JSON.stringify({ orderId }));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "handled" });
  expect(messages).toEqual([{ orderId }]);
});

test("acknowledges a paid-fulfillment task whose payload is invalid", async () => {
  const handler = serve(
    paidFulfillmentQueueRoute(false, fulfill()),
    tasksEnvironment
  );

  for (const body of ["not json", JSON.stringify({ orderId: 7 })]) {
    const response = await deliver(handler, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "invalid" });
  }
  expect(messages).toHaveLength(0);
});

test("retries a paid-fulfillment task whose fulfillment fails", async () => {
  const handler = serve(
    paidFulfillmentQueueRoute(false, fulfill(true)),
    tasksEnvironment
  );

  expect((await deliver(handler, JSON.stringify({ orderId }))).status).toBe(
    500
  );
});

test("rejects a paid-fulfillment task without the tasks invoker's identity", async () => {
  const handler = serve(
    paidFulfillmentQueueRoute(false, fulfill()),
    tasksEnvironment
  );

  expect(
    (
      await call(queuePath, handler, {
        method: "POST",
        body: JSON.stringify({ orderId }),
      })
    ).status
  ).toBe(401);
  expect(
    (
      await call(queuePath, handler, {
        method: "POST",
        headers: await bearer({ aud: tasksAudience, email: "other-invoker" }),
        body: JSON.stringify({ orderId }),
      })
    ).status
  ).toBe(403);
  expect(messages).toHaveLength(0);
});

test("mounts the cron on the scheduler worker and the queue on the tasks worker, without provider config", async () => {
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
      (await call(queuePath, handler, { method: "POST", body: "{}" })).status
    ).toBe(role === "tasks-worker" ? 401 : 404);
  }
});
