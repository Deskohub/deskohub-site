import assert from "node:assert/strict";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { host } from "../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { HttpRouter } from "effect/http";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewServiceStartup } from "./preview-service-startup.ts";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewCacheReceiver } from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.ts";
import {
  frontendEnv, makeGoogleSigner, recordingExpiry,
} from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.test-utils.ts";
import { GoogleAccessToken } from "@deskohub/workspace-backend/shared/backend/google-cloud/google-access-token";
import { PreviewTaskPublisher } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publisher";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { readPreviewRuntimeRecord } from "@deskohub/workspace-infrastructure/src/preview/preview-runtime-binding.mjs";
import { revisionEnvironment } from "@deskohub/workspace-infrastructure/src/preview/preview-frontend.test-utils.ts";
import { connectionsFor } from "@deskohub/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs";

export const signTasks = makeGoogleSigner;
const cache = "workspace-cache-invalidation";
const invalidation = { tags: ["workspace-availability-tables"], paths: ["/en-US/faq"] };

// Capture the actual Cloud Tasks envelope. The queue determines the signing
// account and audience from that envelope, independently of the worker.
async function enqueue(input, resources, topic, message, refuse) {
  const submitted = [];
  const submit = Object.assign(async (url, init) => {
    const { task } = JSON.parse(await new Response(init.body).text());
    assert.equal(init.method, "POST");
    assert.equal(String(url), "https://cloudtasks.googleapis.com/v2/" + task.name.split("/tasks/")[0] + "/tasks");
    submitted.push(task);
    return Response.json({});
  }, { preconnect: globalThis.fetch.preconnect });
  const result = await Effect.runPromiseExit(Effect.flatMap(QueuePublisher, queue => queue.publish({
    topic, message, options: { idempotencyKey: "same" },
  })).pipe(
    Effect.provide(PreviewTaskPublisher(input,submit)),
    Effect.provideService(GoogleAccessToken, {get: Effect.succeed("synthetic"), invalidate: () => Effect.void}),
  ));
  if (refuse) {
    assert.equal(submitted.length, 0);
    return result._tag === "Failure";
  }
  assert.equal(result._tag, "Success");
  assert.equal(submitted.length, 1);
  const [{ name, httpRequest }] = submitted;
  const queue = name.split("/queues/")[1].split("/")[0];
  assert.equal(queue, resources.queues[topic]);
  return { topic, queue, target: httpRequest.url, httpRequest };
}

export async function taskWorker(mock, options, signer) {
  const record = await readPreviewRuntimeRecord(options);
  const binding = decodePreviewEnvironmentBinding(record);
  assert.ok(binding);
  const { expected, deployment } = binding;
  const { prNumber, commitSha } = expected;
  const { generation, desired: { resources } } = previewProofIdentity(expected);
  const databaseUrl = connectionsFor(prNumber).pooled;
  const origin = "https://" + host(prNumber,commitSha);
  assert.equal(deployment.origin, origin);
  const runtime = role => {
    const records = [...mock.running.values()].filter(({revision}) =>
      revision.service.endsWith("/" + resources.services[role]));
    assert.equal(records.length, 1);
    return revisionEnvironment(records[0].revision);
  };
  const events = recordingExpiry();
  const receive = previewCacheReceiver({
    ...binding, databaseUrl, env: { ...frontendEnv(expected), VERCEL_URL: host(prNumber,commitSha) },
  },{ ...events, googleIdentityKeys:signer.keys });
  const sent = [], minted = [];
  let replay;
  const deliveries = [];
  const consumers = Object.fromEntries(previewQueueTopics.filter(topic => topic !== cache).map(topic =>
    [topic, (delivery, mode) => Effect.sync(() => {
      assert.equal(delivery.topic, topic);
      deliveries.push({topic, mode, payload: delivery.payload});
      return { _tag:"Handled" };
    })]));
  const routes = previewServiceStartup({
    role: "tasks-worker", binding: record, databaseUrl,
    env: { ...runtime("tasks-worker"), WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: origin },
    consumers,
    transport: {
    keys: signer.keys,
    mintIdToken: audience => Effect.promise(async () => {
      minted.push(audience);
      return Redacted.make(await signer.sign({email: resources.service_accounts.worker, audience}));
    }),
    send: request => Effect.gen(function* () {
      sent.push(request.url);
      const body = yield* Effect.promise(() => request.clone().text());
      replay = other => new Request((other ?? origin) + new URL(request.url).pathname, {
        method:request.method, headers:request.headers, body,
      });
      return yield* receive(request);
    }),
    },
  });
  const {handler,dispose} = HttpRouter.toWebHandler(routes, {disableLogger:true});
  const publish = (role, topic = cache, message = invalidation, refuse = false) =>
    enqueue({role,expected,databaseUrl,env:runtime(role)}, resources, topic, message, refuse);
  const status = async response => (await Effect.runPromise(response)).status;
  return {
    expired:events.calls, sent, minted, origin, generation,
    deliveries, dispose, publish, refused:(role, topic, message) => publish(role, topic, message, true),
    health: async () => (await handler(new Request("https://worker.invalid/healthz"))).status,
    unserved: () => Promise.all(["/rpc","/api/queues/workspace/fio-account-poll",
      "/api/queues/workspace/email-campaign-send"].map(async path =>
      (await handler(new Request("https://worker.invalid"+path,{method:"POST"}))).status)),
    receive: request => status(receive(request)),
    lastCallback: other => replay(other),
    deliver: async ({ topic, queue, httpRequest }, { rewriteRoute = false } = {}) => {
      const { oidcToken, url, body, httpMethod } = httpRequest;
      const headers = new Headers(httpRequest.headers);
      const token = await signer.sign({email:oidcToken.serviceAccountEmail, audience:oidcToken.audience});
      headers.set("authorization","Bearer " + token);
      headers.set("x-cloudtasks-queuename", rewriteRoute ? resources.queues[topic] : queue);
      if (rewriteRoute) headers.set(previewGenerationHeader,generation);
      return (await handler(new Request(url, {method:httpMethod,headers,body:Buffer.from(body,"base64")}))).status;
    },
  };
}
