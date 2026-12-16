import { expect, test } from "bun:test";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { GoogleAccessToken } from "../google-cloud/google-access-token";
import { taskId } from "./cloud-tasks-queue-publisher";
import { PreviewTaskPublisher } from "./preview-task-publisher";
import { QueuePublisher } from "./queue-publisher";

const runtimeFor = (prNumber: number, role: PreviewRole = "api") => {
  const url = `postgresql://synthetic:synthetic@ep-synthetic-proof-${prNumber}.eu-central-1.aws.neon.tech/neondb?sslmode=require`;
  const databaseEndpoint = previewDatabaseEndpoint(url);
  if (!databaseEndpoint) throw new Error("Missing test endpoint");
  const expected = {
    prNumber,
    headRef: `test/pr-${prNumber}`,
    commitSha: "a".repeat(40),
    deploymentId: `dpl_Synthetic${prNumber}`,
    neonBranchId: `br-synthetic-${prNumber}`,
    databaseEndpoint,
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing test identity");
  const { desired, workerOrigin } = identity;
  const service = desired.resources.services[role];
  const env = {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_TASKS_AUDIENCE: "https://ignored.example.test",
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: "ignored",
  };
  return {
    input: { role, expected, env, databaseUrl: Redacted.make(url) },
    resources: desired.resources,
    workerOrigin,
  };
};

const automation = "workspace-email-automation-unit";
const paid = "workspace-paid-fulfillment";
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
                headers: { "Content-Type": "application/json" },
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

test("preserves Cloud Tasks duplicate acknowledgement", async () => {
  const { result } = await publish(runtimeFor(1878), paid, 409);
  expect(result).toMatchObject({ _tag: "Success", success: "duplicate" });
});
