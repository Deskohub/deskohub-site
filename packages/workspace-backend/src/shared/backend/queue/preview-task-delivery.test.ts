import { expect, test } from "bun:test";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect } from "effect";
import { runtimeFor } from "../../preview-runtime.test-utils";
import { previewTaskDelivery } from "./preview-task-delivery";
import type {
  QueueDelivery,
  QueueDeliveryMode,
  QueueDeliveryOutcome,
} from "./queue-consumer";
import {
  isWorkspaceQueueTopic,
  workspaceQueueTopics,
} from "./workspace-queue-topics";

type Runtime = ReturnType<typeof runtimeFor>;

const paid = "workspace-paid-fulfillment";
const handled: QueueDeliveryOutcome = { _tag: "Handled" };

const previewTopics = new Set<string>(previewQueueTopics);

/** Builds a delivery from inputs the types would refuse. */
const deliveryFor = (
  input: object | null,
  topic: string,
  consume: Parameters<typeof previewTaskDelivery>[2]
): ReturnType<typeof previewTaskDelivery> =>
  Reflect.apply(previewTaskDelivery, undefined, [input, topic, consume]);

const topicPath = (topic: string) =>
  isWorkspaceQueueTopic(topic)
    ? workspaceQueueTopics[topic]
    : `/api/queues/workspace/${topic}`;

const deliveryInput = ({ input }: Runtime) => ({
  expected: input.expected,
  env: input.env,
  databaseUrl: input.databaseUrl,
});

/** A Cloud Tasks delivery that the given runtime's queue would send. */
const taskRequest = (
  runtime: Runtime,
  topic: string,
  init: {
    readonly url?: string;
    readonly method?: string;
    readonly headers?: Record<string, string | undefined>;
    readonly body?: string;
  } = {}
) => {
  const queueId = new Map(Object.entries(runtime.resources.queues)).get(topic);
  const headers = new Headers();
  for (const [name, value] of Object.entries({
    "content-type": "application/json",
    "x-cloudtasks-queuename": queueId,
    "x-cloudtasks-taskname": "task-7",
    "x-cloudtasks-taskretrycount": "2",
    [previewGenerationHeader]: runtime.generation,
    ...init.headers,
  })) {
    if (value !== undefined) headers.set(name, value);
  }
  return new Request(init.url ?? `${runtime.workerOrigin}${topicPath(topic)}`, {
    method: init.method ?? "POST",
    headers,
    body: init.method === "GET" ? undefined : (init.body ?? '{"version":1}'),
  });
};

const deliver = async (
  runtime: Runtime,
  topic: string,
  request: Request,
  outcome: QueueDeliveryOutcome = handled
) => {
  const seen: { delivery: QueueDelivery; mode: QueueDeliveryMode }[] = [];
  const delivery = deliveryFor(
    deliveryInput(runtime),
    topic,
    (delivery, mode) =>
      Effect.sync(() => {
        seen.push({ delivery, mode });
        return outcome;
      })
  );
  const response = await Effect.runPromise(delivery(request));
  return { response, seen, bodyUsed: request.bodyUsed };
};

const expectRefused = async (
  result: Awaited<ReturnType<typeof deliver>>
): Promise<void> => {
  expect(result.response.status).toBe(503);
  expect(result.response.headers.get("cache-control")).toBe(
    "private, no-store"
  );
  expect(await result.response.text()).toBe("");
  expect(result.bodyUsed).toBe(false);
  expect(result.seen).toEqual([]);
};

test("delivers every preview topic to the consumer in preview mode", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  for (const topic of previewQueueTopics) {
    const result = await deliver(runtime, topic, taskRequest(runtime, topic));
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ status: "handled" });
    expect(result.seen).toEqual([
      {
        delivery: {
          topic,
          messageId: "task-7",
          deliveryCount: 3,
          payload: { version: 1 },
        },
        mode: "preview",
      },
    ]);
  }
});

test("ignores the origin the Cloud Run proxy presents", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  const result = await deliver(
    runtime,
    paid,
    taskRequest(runtime, paid, {
      url: `http://localhost:8080${workspaceQueueTopics[paid]}`,
    })
  );
  expect(result.response.status).toBe(200);
  expect(result.seen).toHaveLength(1);
});

test("keeps Cloud Tasks retries and invalid-body acknowledgements", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  const retried = await deliver(runtime, paid, taskRequest(runtime, paid), {
    _tag: "Failed",
    reason: "unclassified",
    action: { _tag: "RetryDefault" },
  });
  expect(retried.response.status).toBe(500);
  expect(retried.seen).toHaveLength(1);

  const invalid = await deliver(
    runtime,
    paid,
    taskRequest(runtime, paid, { body: "not json" })
  );
  expect(invalid.response.status).toBe(200);
  expect(await invalid.response.json()).toEqual({ status: "invalid" });
  expect(invalid.seen).toEqual([]);
});

test("verifies the tasks worker role whatever role the input carries", async () => {
  const worker = runtimeFor(1878, "tasks-worker");
  const asApi = deliveryFor(
    { ...deliveryInput(worker), role: "api" },
    paid,
    () => Effect.succeed(handled)
  );
  const response = await Effect.runPromise(asApi(taskRequest(worker, paid)));
  expect(response.status).toBe(200);

  for (const role of ["api", "scheduler-worker"] as const) {
    const runtime = runtimeFor(1878, role);
    await expectRefused(
      await deliver(runtime, paid, taskRequest(runtime, paid))
    );
  }
});

test("refuses a same-head sibling PR's queue or generation", async () => {
  const own = runtimeFor(1878, "tasks-worker");
  const sibling = runtimeFor(18780, "tasks-worker");
  expect(sibling.generation).not.toBe(own.generation);
  expect(sibling.resources.queues[paid]).not.toBe(own.resources.queues[paid]);

  for (const [runtime, other] of [
    [own, sibling],
    [sibling, own],
  ] as const) {
    await expectRefused(await deliver(runtime, paid, taskRequest(other, paid)));
    for (const header of [
      "x-cloudtasks-queuename",
      previewGenerationHeader,
    ] as const) {
      const otherValue = taskRequest(other, paid).headers.get(header);
      await expectRefused(
        await deliver(
          runtime,
          paid,
          taskRequest(runtime, paid, {
            headers: { [header]: otherValue ?? undefined },
          })
        )
      );
    }
  }
});

test("refuses topics the preview does not deliver", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  const queueId = runtime.resources.queues[paid];
  for (const topic of Object.keys(workspaceQueueTopics)) {
    if (previewTopics.has(topic)) continue;
    await expectRefused(
      await deliver(
        runtime,
        topic,
        taskRequest(runtime, topic, {
          headers: { "x-cloudtasks-queuename": queueId },
        })
      )
    );
  }
  await expectRefused(
    await deliver(runtime, "constructor", taskRequest(runtime, "constructor"))
  );
});

test("refuses a malformed delivery before reading its body", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  const { project, region, queues } = runtime.resources;
  const path = workspaceQueueTopics[paid];
  const origin = runtime.workerOrigin;
  const malformed: Parameters<typeof taskRequest>[2][] = [
    { method: "PUT" },
    { method: "GET" },
    { url: `${origin}${path}?retry=1` },
    { url: `${origin}${path}?` },
    { url: `${origin}${path}#retry` },
    { url: `${origin}${path}#` },
    { url: `${origin}${path}/` },
    { url: `${origin}${path.toUpperCase()}` },
    {
      url: `${origin}${workspaceQueueTopics["workspace-late-payment-recovery"]}`,
    },
    { headers: { "x-cloudtasks-queuename": undefined } },
    { headers: { "x-cloudtasks-queuename": "" } },
    { headers: { "x-cloudtasks-queuename": paid } },
    {
      headers: {
        "x-cloudtasks-queuename": queues["workspace-late-payment-recovery"],
      },
    },
    {
      headers: {
        "x-cloudtasks-queuename": `projects/${project}/locations/${region}/queues/${queues[paid]}`,
      },
    },
    {
      headers: { "x-cloudtasks-queuename": `${queues[paid]}, ${queues[paid]}` },
    },
    { headers: { [previewGenerationHeader]: undefined } },
    { headers: { [previewGenerationHeader]: "" } },
    { headers: { [previewGenerationHeader]: ` ${runtime.generation}x` } },
    {
      headers: {
        [previewGenerationHeader]: `${runtime.generation}, ${runtime.generation}`,
      },
    },
  ];
  for (const init of malformed) {
    await expectRefused(
      await deliver(runtime, paid, taskRequest(runtime, paid, init))
    );
  }

  const repeated = taskRequest(runtime, paid);
  repeated.headers.append("x-cloudtasks-queuename", queues[paid]);
  await expectRefused(await deliver(runtime, paid, repeated));
});

test("verifies once, so a mismatched runtime stays refused and later input changes do nothing", async () => {
  const runtime = runtimeFor(1878, "tasks-worker");
  const delivery = previewTaskDelivery(deliveryInput(runtime), paid, () =>
    Effect.succeed(handled)
  );
  Object.assign(runtime.input.env, { K_SERVICE: "changed" });
  runtime.input.expected.prNumber++;
  const accepted = await Effect.runPromise(
    delivery(taskRequest(runtime, paid))
  );
  expect(accepted.status).toBe(200);

  const mismatched = runtimeFor(1878, "tasks-worker");
  Object.assign(mismatched.input.env, {
    WORKSPACE_PREVIEW_WORKER_ORIGIN: "https://changed.example.test",
  });
  await expectRefused(
    await deliver(mismatched, paid, taskRequest(mismatched, paid))
  );

  for (const input of [null, {}, { ...deliveryInput(runtime), env: null }]) {
    const refused = deliveryFor(input, paid, () => Effect.succeed(handled));
    const response = await Effect.runPromise(
      refused(taskRequest(runtime, paid))
    );
    expect(response.status).toBe(503);
  }
});
