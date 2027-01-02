import { afterEach, expect, test } from "bun:test";
import { PersonAnonymisationWorker } from "@deskohub/workspace-backend/features/account/backend/person-anonymisation-worker";
import { Effect, Layer } from "effect";
import { personAnonymisationsRoute } from "./person-anonymisations-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/person-anonymisations";
const limits: number[] = [];
const worker = (fail = false) =>
  Layer.succeed(PersonAnonymisationWorker, {
    run: ({ limit }) => {
      limits.push(limit);
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed({ outcome: "not-configured", waiting: 2 });
    },
  });

afterEach(async () => {
  limits.length = 0;
  await disposeServers();
});

test("runs a bounded batch of due anonymisations for the scheduler invoker", async () => {
  const handler = serve(
    personAnonymisationsRoute(worker()),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    outcome: "not-configured",
    waiting: 2,
  });
  expect(limits).toEqual([25]);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(
    personAnonymisationsRoute(worker()),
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
  expect(limits).toEqual([]);
});

test("answers a failed run with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    personAnonymisationsRoute(worker(true)),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

test.each([
  ["scheduler-worker", 401],
  ["api", 404],
  ["tasks-worker", 404],
])(
  "the %s role, built without provider config, answers the anonymisation path with %i",
  async (role, status) => {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      { ...schedulerEnvironment, WORKSPACE_SERVICE_ROLE: role }
    );
    expect((await call(path, handler)).status).toBe(status);
  }
);
