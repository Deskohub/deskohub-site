import { afterEach, expect, test } from "bun:test";
import { AutomationUnitProcessor } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
import { CampaignDeliveryService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-delivery.service";
import { Effect, Layer } from "effect";
import {
  emailAutomationsRoute,
  emailAutomationUnitRoute,
  emailCampaignSendRoute,
} from "./email-campaign-routes";
import { workspaceRoutes } from "./routes";
import {
  bearer,
  call,
  disposeServers,
  schedulerEnvironment,
  serve,
  tasksBearer,
  tasksEnvironment,
} from "./worker-route.test-utils";

const cronPath = "/api/cron/workspace/email-automations";
const unitPath = "/api/queues/workspace/email-automation-unit";
const sendPath = "/api/queues/workspace/email-campaign-send";
const unitId = "00000000-0000-4000-8000-000000000001";
const sendId = "00000000-0000-4000-8000-000000000002";
const summary = { promoted: 1 };

let plans = 0;
const units: string[] = [];
const attempts: { sendId: string; deliveryAttempt: number }[] = [];

const plan = (fail = false) =>
  Effect.suspend(() => {
    plans += 1;
    return fail ? Effect.die("database unavailable") : Effect.succeed(summary);
  });

const processor = (fail = false) =>
  Layer.mock(AutomationUnitProcessor)({
    process: (id) => {
      units.push(id);
      return fail ? Effect.die("database unavailable") : Effect.succeed("done");
    },
  });

const delivery = (fail = false) =>
  Layer.mock(CampaignDeliveryService)({
    deliverAttempt: (attempt) => {
      attempts.push(attempt);
      return fail ? Effect.die("database unavailable") : Effect.succeed("sent");
    },
  });

const deliver = async (
  path: string,
  handler: (request: Request) => Promise<Response>,
  body: string
) =>
  call(path, handler, {
    method: "POST",
    headers: {
      ...(await tasksBearer()),
      "x-cloudtasks-taskname": "email-task-1",
    },
    body,
  });

afterEach(async () => {
  plans = 0;
  units.length = 0;
  attempts.length = 0;
  await disposeServers();
});

test("plans email automations for the scheduler invoker", async () => {
  const handler = serve(emailAutomationsRoute(plan()), schedulerEnvironment);
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(summary);
  expect(plans).toBe(1);
});

test("rejects automation planning without the scheduler invoker's identity", async () => {
  const handler = serve(emailAutomationsRoute(plan()), schedulerEnvironment);

  expect((await call(cronPath, handler)).status).toBe(401);
  expect(
    (
      await call(cronPath, handler, {
        headers: await bearer({ email: "other-invoker" }),
      })
    ).status
  ).toBe(403);
  expect(plans).toBe(0);
});

test("answers failed automation planning with a bodiless 500", async () => {
  const handler = serve(
    emailAutomationsRoute(plan(true)),
    schedulerEnvironment
  );
  const response = await call(cronPath, handler, { headers: await bearer() });

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
});

const queues = [
  {
    name: "automation unit",
    path: unitPath,
    route: (fail?: boolean) => emailAutomationUnitRoute(false, processor(fail)),
    valid: { unitId },
    invalid: { unitId: 7 },
    received: () => units,
    expected: [unitId],
  },
  {
    name: "campaign send",
    path: sendPath,
    route: (fail?: boolean) => emailCampaignSendRoute(false, delivery(fail)),
    valid: { sendId, deliveryAttempt: 1 },
    invalid: { sendId, deliveryAttempt: 0 },
    received: () => attempts,
    expected: [{ sendId, deliveryAttempt: 1 }],
  },
];

for (const queue of queues) {
  test(`handles the ${queue.name} a task names`, async () => {
    const handler = serve(queue.route(), tasksEnvironment);
    const response = await deliver(
      queue.path,
      handler,
      JSON.stringify(queue.valid)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "handled" });
    expect(queue.received()).toEqual(queue.expected);
  });

  test(`acknowledges a ${queue.name} task whose payload is invalid`, async () => {
    const handler = serve(queue.route(), tasksEnvironment);

    for (const body of ["not json", JSON.stringify(queue.invalid)]) {
      const response = await deliver(queue.path, handler, body);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "invalid" });
    }
    expect(queue.received()).toHaveLength(0);
  });

  test(`retries a ${queue.name} task whose handling fails`, async () => {
    const handler = serve(queue.route(true), tasksEnvironment);
    const response = await deliver(
      queue.path,
      handler,
      JSON.stringify(queue.valid)
    );

    expect(response.status).toBe(500);
  });

  test(`rejects a ${queue.name} task without the tasks invoker's identity`, async () => {
    const handler = serve(queue.route(), tasksEnvironment);
    const body = JSON.stringify(queue.valid);

    expect(
      (await call(queue.path, handler, { method: "POST", body })).status
    ).toBe(401);
    expect(
      (
        await call(queue.path, handler, {
          method: "POST",
          headers: await tasksBearer({ email: "other-invoker" }),
          body,
        })
      ).status
    ).toBe(403);
    expect(queue.received()).toHaveLength(0);
  });
}

test("mounts the automation cron on the scheduler worker and the email queues on the tasks worker, without provider config", async () => {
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
    for (const path of [unitPath, sendPath]) {
      expect(
        (await call(path, handler, { method: "POST", body: "{}" })).status
      ).toBe(role === "tasks-worker" ? 401 : 404);
    }
  }
});
