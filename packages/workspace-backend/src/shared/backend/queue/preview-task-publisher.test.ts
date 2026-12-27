import { expect, test } from "bun:test";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect, Schema } from "effect";
import { runtimeFor } from "../../preview-runtime.test-utils";
import { GoogleAccessToken } from "../google-cloud/google-access-token";
import { taskId } from "./cloud-tasks-queue-publisher";
import { previewTaskDelivery } from "./preview-task-delivery";
import { PreviewTaskPublisher } from "./preview-task-publisher";
import { QueuePublisher } from "./queue-publisher";

const automation = "workspace-email-automation-unit";
const paid = "workspace-paid-fulfillment";
const holdCleanup = "workspace-reservation-hold-cleanup";
const publish = (
  runtime: ReturnType<typeof runtimeFor>,
  topic: string,
  status = 200
) => {
  const requests: { endpoint: string; body: unknown }[] = [];
  let reads = 0;
  const transport = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        endpoint: String(url),
        body: JSON.parse(await new Response(init?.body).text()),
      });
      return Response.json({ error: { status: "ALREADY_EXISTS" } }, { status });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  return Effect.gen(function* () {
    const publisher = yield* QueuePublisher;
    Object.assign(runtime.input.env, {
      WORKSPACE_PREVIEW_WORKER_ORIGIN: "https://changed.example.test",
    });
    runtime.input.expected.prNumber++;
    const result = yield* Effect.result(
      publisher.publish({
        topic,
        message: { version: 1 },
        options: { idempotencyKey: "same" },
      })
    );
    return { result, requests, reads };
  }).pipe(
    Effect.provide(PreviewTaskPublisher(runtime.input, transport)),
    Effect.provideService(GoogleAccessToken, {
      get: Effect.sync(() => {
        reads++;
        return "synthetic";
      }),
      invalidate: () => Effect.void,
    }),
    Effect.runPromise
  );
};

test("same-head siblings with the same task key deliver only to their own tagged workers", async () => {
  await Promise.all(
    [
      runtimeFor(1878),
      runtimeFor(18780),
      runtimeFor(1878, "scheduler-worker"),
      runtimeFor(18780, "tasks-worker"),
    ].map(async (runtime) => {
      const { resources, workerOrigin } = runtime;
      const topic = runtime.input.role === "api" ? paid : automation;
      const queue = `projects/${resources.project}/locations/${resources.region}/queues/${resources.queues[topic]}`;
      const { requests, result } = await publish(runtime, topic);
      expect(result).toMatchObject({ _tag: "Success", success: "published" });
      expect(requests).toEqual([
        {
          endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
          body: {
            task: {
              name: `${queue}/tasks/${taskId("same")}`,
              httpRequest: {
                url: `${workerOrigin}/api/queues/workspace/${topic.slice("workspace-".length)}`,
                httpMethod: "POST",
                headers: {
                  "Content-Type": "application/json",
                  [previewGenerationHeader]: runtime.generation,
                },
                body: Buffer.from('{"version":1}').toString("base64"),
                oidcToken: {
                  serviceAccountEmail:
                    resources.service_accounts["tasks-invoker"],
                  audience: resources.service_origins["tasks-worker"],
                },
              },
            },
          },
        },
      ]);
    })
  );
});

test("no default queue or token read for forbidden topics or an invalid runtime", async () => {
  for (const topic of [
    automation,
    "workspace-fio-account-poll",
    "workspace-email-campaign-send",
    "unknown",
    "constructor",
    paid,
  ]) {
    const runtime = runtimeFor(1878);
    if (topic === paid)
      runtime.input.expected = runtimeFor(18780).input.expected;
    const { reads, requests, result } = await publish(runtime, topic);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "QueueMessageSendError", topic },
    });
    expect(reads).toBe(0);
    expect(requests).toEqual([]);
  }
});

test("workers publish no hold cleanup and read no token, while the API still does", async () => {
  for (const role of ["tasks-worker", "scheduler-worker"] as const) {
    const { reads, requests, result } = await publish(
      runtimeFor(1878, role),
      holdCleanup
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "QueueMessageSendError", topic: holdCleanup },
    });
    expect(reads).toBe(0);
    expect(requests).toEqual([]);
  }
  const api = runtimeFor(1878);
  const { reads, requests, result } = await publish(api, holdCleanup);
  expect(result).toMatchObject({ _tag: "Success", success: "published" });
  expect(reads).toBe(1);
  expect(requests.map(({ endpoint }) => endpoint)).toEqual([
    `https://cloudtasks.googleapis.com/v2/projects/${api.resources.project}/locations/${api.resources.region}/queues/${api.resources.queues[holdCleanup]}/tasks`,
  ]);
});

test("preserves Cloud Tasks duplicate acknowledgement", async () => {
  const { result } = await publish(runtimeFor(1878), paid, 409);
  expect(result).toMatchObject({ _tag: "Success", success: "duplicate" });
});

const decodeTask = Schema.decodeUnknownSync(
  Schema.Struct({
    task: Schema.Struct({
      name: Schema.String,
      httpRequest: Schema.Struct({
        url: Schema.String,
        httpMethod: Schema.String,
        headers: Schema.Record(Schema.String, Schema.String),
        body: Schema.String,
      }),
    }),
  })
);

const deliveryRequest = (
  { name, httpRequest }: ReturnType<typeof decodeTask>["task"],
  queue: string,
  generation?: string
) => {
  const headers = new Headers(httpRequest.headers);
  headers.set("x-cloudtasks-queuename", queue);
  headers.set("x-cloudtasks-taskname", name.split("/").at(-1) ?? "");
  headers.set("x-cloudtasks-taskretrycount", "2");
  if (generation) headers.set(previewGenerationHeader, generation);
  return new Request(httpRequest.url, {
    method: httpRequest.httpMethod,
    headers,
    body: Buffer.from(httpRequest.body, "base64").toString(),
  });
};

test("same-head workers consume only their own task even if the delivery queue or generation is swapped", async () => {
  await Promise.all(
    [1878, 18780].map(async (pr) => {
      const sibling = pr === 1878 ? 18780 : 1878;
      const worker = runtimeFor(pr, "tasks-worker");
      const other = runtimeFor(sibling, "tasks-worker");
      const { requests } = await publish(runtimeFor(pr), paid);
      const task = decodeTask(requests[0]?.body).task;
      const deliveries: unknown[] = [];
      const deliver = previewTaskDelivery(
        worker.input,
        paid,
        (delivery, mode) => {
          deliveries.push({ delivery, mode });
          return Effect.succeed({ _tag: "Handled" });
        }
      );
      const send = (queue: string, generation?: string) =>
        Effect.runPromise(deliver(deliveryRequest(task, queue, generation)));
      expect((await send(other.resources.queues[paid])).status).toBe(503);
      expect(
        (await send(worker.resources.queues[paid], other.generation)).status
      ).toBe(503);
      expect(deliveries).toEqual([]);
      const response = await send(worker.resources.queues[paid]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "handled" });
      expect(deliveries).toEqual([
        {
          mode: "preview",
          delivery: {
            topic: paid,
            messageId: taskId("same"),
            deliveryCount: 3,
            payload: { version: 1 },
          },
        },
      ]);
    })
  );
});

test("a redeployment at the same commit refuses an earlier task on the same queue", async () => {
  const pr = 1878;
  const worker = runtimeFor(pr, "tasks-worker");
  const publisher = runtimeFor(pr);
  const old = await publish(runtimeFor(pr), paid);
  for (const { input } of [worker, publisher]) {
    input.expected.deploymentId = "dpl_Redeployed1878";
    input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = input.expected.deploymentId;
  }
  const current = await publish(publisher, paid);
  const deliveries: unknown[] = [];
  const deliver = previewTaskDelivery(worker.input, paid, (delivery) => {
    deliveries.push(delivery);
    return Effect.succeed({ _tag: "Handled" });
  });
  const queue = worker.resources.queues[paid];
  const stale = deliveryRequest(decodeTask(old.requests[0]?.body).task, queue);
  const fresh = deliveryRequest(
    decodeTask(current.requests[0]?.body).task,
    queue
  );
  expect(stale.url).toBe(fresh.url);
  expect((await Effect.runPromise(deliver(stale))).status).toBe(503);
  expect(stale.bodyUsed).toBe(false);
  expect(deliveries).toEqual([]);
  expect((await Effect.runPromise(deliver(fresh))).status).toBe(200);
  expect(deliveries).toHaveLength(1);
});
