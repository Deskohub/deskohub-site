import assert from "node:assert/strict";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { host } from "../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  pilotCallbackOriginVariable, previewCallbackOriginFingerprint, previewCallbackOriginFingerprintVariable,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewServiceHost } from "./preview-service-host.ts";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewCacheReceiver } from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.ts";
import {
  frontendEnv, makeGoogleSigner, recordingExpiry,
} from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.test-utils.ts";
import { GoogleAccessToken } from "@deskohub/workspace-backend/shared/backend/google-cloud/google-access-token";
import { PreviewTaskPublisher } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publisher";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { readPreviewRuntimeRecord } from "@deskohub/workspace-infrastructure/src/preview/preview-runtime-binding.mjs";
import { revisionEnvironment } from "@deskohub/workspace-infrastructure/src/preview/preview-frontend.test-utils.ts";
import { connectionsFor } from "@deskohub/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs";

export const signTasks = makeGoogleSigner;
const cache = "workspace-cache-invalidation";
const invalidation = { tags: ["workspace-availability-tables"], paths: ["/en-US/faq"] };

// Capture the actual Cloud Tasks envelope. The queue determines the signing
// account and audience from that envelope, independently of the worker.
function simulatedTasks(resources) {
  const submitted = [];
  const submit = Object.assign(async (url, init) => {
    const { task } = JSON.parse(await new Response(init.body).text());
    assert.equal(init.method, "POST");
    assert.equal(String(url), "https://cloudtasks.googleapis.com/v2/" + task.name.split("/tasks/")[0] + "/tasks");
    submitted.push(task);
    return Response.json({});
  }, { preconnect: globalThis.fetch.preconnect });
  const take = topic => {
    assert.equal(submitted.length, 1);
    const { name, httpRequest } = submitted.shift();
    const queue = name.split("/queues/")[1].split("/")[0];
    assert.equal(queue, resources.queues[topic]);
    return { topic, queue, target: httpRequest.url, httpRequest };
  };
  return { submit, submitted, take };
}

async function enqueue(input, resources, topic, message, refuse) {
  const { submit, submitted, take } = simulatedTasks(resources);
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
  return take(topic);
}

const paid = "workspace-paid-fulfillment";

// Exercise the application publisher inside the API request context. No
// payment or checkout provider participates in this synthetic mutation.
function publicationRoutes(generation) {
  return path => HttpRouter.add("POST", path,
    Effect.flatMap(QueuePublisher, queue => queue.publish({
      topic: paid, message: { marker: generation }, options: { idempotencyKey: generation }
    })).pipe(
      Effect.provide(ConfiguredCloudTasksPublisher),
      Effect.match({
        onFailure: () => HttpServerResponse.empty({ status:503 }),
        onSuccess: () => HttpServerResponse.empty({ status:204 }),
      })
    )
  );
}

export async function publishedRuntime(mock,options,installation) {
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
    return revisionEnvironment(records[0].revision, name=>{
      const stored=mock.recordVersions.get(name);
      assert.deepEqual(stored,record);
      if(!installation)return stored;
      assert.equal(installation.name,name);
      assert.deepEqual(installation.bytes,stored);
      return installation.bytes;
    });
  };
  const fingerprint = runtime("tasks-worker")[previewCallbackOriginFingerprintVariable];
  assert.equal(fingerprint, previewCallbackOriginFingerprint(origin));
  for (const role of ["api", "scheduler-worker", "tasks-worker"]) {
    assert.equal(Object.hasOwn(runtime(role), pilotCallbackOriginVariable), false);
    assert.equal(Object.hasOwn(runtime(role), previewCallbackOriginFingerprintVariable), role === "tasks-worker");
  }
  const env = { ...frontendEnv(expected), VERCEL_URL: host(prNumber,commitSha) };
  return {expected,deployment,record,env,databaseUrl,origin,generation,resources,fingerprint,runtime};
}

export async function taskWorker(mock, options, signer, startFrontend) {
  const {expected,deployment,record,env,databaseUrl,origin,generation,resources,fingerprint,runtime}=await publishedRuntime(mock,options);
  const events = recordingExpiry();
  const { submit, submitted, take } = simulatedTasks(resources);
  const tokens = [];
  const publication = role => startFrontend && ({
    access: {
      get: Effect.sync(() => { tokens.push(role); return "synthetic"; }),
      invalidate: () => Effect.void,
    },
    transport: submit,
  });
  const api = startFrontend && HttpRouter.toWebHandler(previewServiceHost({
    role: "api", env: runtime("api"), databaseUrl,
    apiRoutes: publicationRoutes(generation),
  }, publication("api")), {disableLogger:true});
  const expire = { expireTag: events.expireTag, expirePath: events.expirePath, googleIdentityKeys:signer.keys };
  const frontend = startFrontend?.({binding:record.slice(), env, databaseUrl}, {
    ...expire,
    send: async request => {
      if (request.invoker !== resources.service_accounts["frontend-invoker"] ||
          request.audience !== resources.service_origins.api) return new Response(null,{status:403});
      return api.handler(new Request(request.url,request.init));
    },
  });
  if (startFrontend) assert.ok(frontend);
  const receive = startFrontend ? frontend.receive :
    previewCacheReceiver({ expected, deployment, databaseUrl, env }, expire);
  const sent = [], minted = [];
  let replay;
  const deliveries = [];
  const consumers = Object.fromEntries(previewQueueTopics.filter(topic => topic !== cache).map(topic =>
    [topic, (delivery, mode) => Effect.gen(function* () {
      assert.equal(delivery.topic, topic);
      deliveries.push({topic, mode, payload: delivery.payload});
      if (startFrontend && topic === paid) {
        assert.equal(delivery.payload.marker, generation);
        yield* Effect.flatMap(CacheInvalidation, cache => cache.invalidate(invalidation.tags))
          .pipe(Effect.provide(WorkerCacheInvalidation));
      }
      return { _tag:"Handled" };
    })]));
  const routes = previewServiceHost({
    role: "tasks-worker", databaseUrl,
    env: runtime("tasks-worker"),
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
  }, publication("tasks-worker"));
  const worker = HttpRouter.toWebHandler(routes, {disableLogger:true});
  const { handler } = worker;
  const dispose = () => Promise.all([worker.dispose(), api?.dispose()]);
  const publish = (role, topic = cache, message = invalidation, refuse = false) =>
    enqueue({role,expected,databaseUrl,env:runtime(role)}, resources, topic, message, refuse);
  const status = async response => (await Effect.runPromise(response)).status;
  return {
    api, frontend, take, tokens, pending:submitted,
    expired:events.calls, sent, minted, origin, generation, fingerprint,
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
