import { afterEach, expect, test } from "bun:test";
import { Layer } from "effect";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
  tasksBearer,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/reservation-access";

afterEach(disposeServers);

test("mounts reservation access only on the scheduler worker", async () => {
  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        ...schedulerEnvironment,
        WORKSPACE_SERVICE_ROLE: role,
      }
    );

    expect((await call(path, handler)).status).toBe(
      role === "scheduler-worker" ? 401 : 404
    );
  }
});

test("requires the scheduler audience and invoker before building job dependencies", async () => {
  const handler = serve(
    workspaceRoutes(() => Layer.empty),
    {
      ...schedulerEnvironment,
      WORKSPACE_SERVICE_ROLE: "scheduler-worker",
    }
  );

  expect(
    (await call(path, handler, { headers: await tasksBearer() })).status
  ).toBe(401);
  expect(
    (
      await call(path, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);

  // The valid invoker reaches the job, which has no provider config in this test.
  const response = await call(path, handler, { headers: await bearer() });
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});
