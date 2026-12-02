import { afterEach, expect, test } from "bun:test";
import { WorkerPostHogEmailDeliveryPolling } from "@deskohub/workspace-backend/workers/posthog-email-delivery-polling";
import { Effect, Layer } from "effect";
import { postHogEmailDeliveriesRoute } from "./posthog-email-deliveries-route";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
} from "./worker-route.test-utils";

const path = "/api/cron/workspace/posthog-email-deliveries";
const triggers: string[] = [];
const polling = (fail = false) =>
  Layer.succeed(WorkerPostHogEmailDeliveryPolling, {
    poll: (trigger) => {
      triggers.push(trigger);
      return fail
        ? Effect.die("database unavailable")
        : Effect.succeed({ outcome: "not-configured" });
    },
  });

afterEach(async () => {
  triggers.length = 0;
  await disposeServers();
});

test("polls due PostHog email deliveries for the scheduler invoker", async () => {
  const handler = serve(
    postHogEmailDeliveriesRoute(polling()),
    schedulerEnvironment
  );
  const response = await call(path, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ outcome: "not-configured" });
  expect(triggers).toEqual(["schedule"]);
});

test("rejects requests without the scheduler invoker's identity", async () => {
  const handler = serve(
    postHogEmailDeliveriesRoute(polling()),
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
  expect(triggers).toEqual([]);
});

test("answers a failed poll with a bodiless 500 so the scheduler retries", async () => {
  const handler = serve(
    postHogEmailDeliveriesRoute(polling(true)),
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
  "the %s role, built without provider config, answers the PostHog email delivery path with %i",
  async (role, status) => {
    const handler = serve(
      workspaceRoutes(() => Layer.empty),
      {
        ...schedulerEnvironment,
        WORKSPACE_SERVICE_ROLE: role,
      }
    );
    expect((await call(path, handler)).status).toBe(status);
  }
);
