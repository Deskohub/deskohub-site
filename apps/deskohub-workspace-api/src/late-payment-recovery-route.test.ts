import { afterEach, expect, test } from "bun:test";
import { LatePaymentRecoveryService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery.service";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { Effect, Layer, Option } from "effect";
import { latePaymentRecoveryRoute } from "./late-payment-recovery-route";
import { workspaceRoutes } from "./routes";
import {
  call,
  disposeServers,
  serve,
  tasksBearer,
  tasksEnvironment,
} from "./worker-route.test-utils";

const path = "/api/queues/workspace/late-payment-recovery";
const recovered: string[] = [];
/** Whether each recovery could queue the website's cache refresh. */
const invalidations: boolean[] = [];
const recovery = (fail = false) =>
  Layer.succeed(LatePaymentRecoveryService, {
    recover: ({ paymentAttemptId }) =>
      Effect.serviceOption(CacheInvalidation).pipe(
        Effect.flatMap((cache) => {
          recovered.push(paymentAttemptId);
          invalidations.push(Option.isSome(cache));
          return fail
            ? Effect.die("database unavailable")
            : Effect.succeed("recovered" as const);
        })
      ),
  });

const deliver = async (
  handler: (request: Request) => Promise<Response>,
  body: string,
  headers: Record<string, string> = {}
) =>
  call(path, handler, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cloudtasks-taskname": "late-payment-1",
      ...headers,
    },
    body,
  });

afterEach(async () => {
  recovered.length = 0;
  invalidations.length = 0;
  await disposeServers();
});

test("recovers the payment attempt a task names for the tasks invoker", async () => {
  const handler = serve(
    latePaymentRecoveryRoute(false, recovery()),
    tasksEnvironment
  );
  const response = await deliver(
    handler,
    JSON.stringify({ paymentAttemptId: "attempt-1" }),
    await tasksBearer()
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "handled" });
  expect(recovered).toEqual(["attempt-1"]);
  expect(invalidations).toEqual([true]);
});

test("rejects tasks without the tasks invoker's identity", async () => {
  const handler = serve(
    latePaymentRecoveryRoute(false, recovery()),
    tasksEnvironment
  );
  const body = JSON.stringify({ paymentAttemptId: "attempt-1" });

  expect((await deliver(handler, body)).status).toBe(401);
  expect(
    (await deliver(handler, body, await tasksBearer({ email: "other" }))).status
  ).toBe(403);
  expect(recovered).toEqual([]);
});

test("acknowledges a task whose payload is not a recovery message", async () => {
  const handler = serve(
    latePaymentRecoveryRoute(false, recovery()),
    tasksEnvironment
  );
  const response = await deliver(
    handler,
    JSON.stringify({ paymentAttemptId: "" }),
    await tasksBearer()
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "invalid" });
  expect(recovered).toEqual([]);
});

test("asks Cloud Tasks to retry when recovery fails", async () => {
  const handler = serve(
    latePaymentRecoveryRoute(false, recovery(true)),
    tasksEnvironment
  );
  const response = await deliver(
    handler,
    JSON.stringify({ paymentAttemptId: "attempt-1" }),
    await tasksBearer()
  );

  expect(response.status).toBe(500);
  expect(recovered).toEqual(["attempt-1"]);
});

test.each([
  ["tasks-worker", 401],
  ["api", 404],
  ["scheduler-worker", 404],
])(
  "the %s role, built without provider config, answers the late-payment recovery path with %i",
  async (role, status) => {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        ...tasksEnvironment,
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await deliver(handler, "{}")).status).toBe(status);
  }
);
