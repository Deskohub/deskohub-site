import assert from "node:assert/strict";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { host } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { previewCacheTask } from "../../../../apps/deskohub-workspace-api/src/preview-cache-task.ts";
import { previewCacheReceiver } from "../../../../apps/deskohub-workspace/shared/rpc/preview-cache-receiver.ts";
import {
  frontendEnv, makeGoogleSigner, recordingExpiry,
} from "../../../../apps/deskohub-workspace/shared/rpc/preview-cache-receiver.test-utils.ts";
import { GoogleAccessToken } from "../../../workspace-backend/src/shared/backend/google-cloud/google-access-token.ts";
import { PreviewTaskPublisher } from "../../../workspace-backend/src/shared/backend/queue/preview-task-publisher.ts";
import { QueuePublisher } from "../../../workspace-backend/src/shared/backend/queue/queue-publisher.ts";
import { readPreviewCacheBinding } from "./preview-cache-binding.mjs";
import { revisionEnvironment } from "./preview-frontend.test-utils.ts";
import { connectionsFor } from "./verify-preview-migration.test-utils.mjs";

export const signTasks = makeGoogleSigner;
const topic = "workspace-cache-invalidation";
const message = { tags: ["workspace-availability-tables"], paths: ["/en-US/faq"] };

// Capture the actual Cloud Tasks envelope. The queue determines the signing
// account and audience from that envelope, independently of the worker.
async function enqueue(input, resources) {
  const submitted = [];
  const submit = Object.assign(async (url, init) => {
    const { task } = JSON.parse(await new Response(init.body).text());
    assert.equal(init.method, "POST");
    assert.equal(String(url), "https://cloudtasks.googleapis.com/v2/" + task.name.split("/tasks/")[0] + "/tasks");
    submitted.push(task);
    return Response.json({});
  }, { preconnect: globalThis.fetch.preconnect });
  await Effect.runPromise(Effect.flatMap(QueuePublisher, queue => queue.publish({
    topic, message, options: { idempotencyKey: "same" },
  })).pipe(
    Effect.provide(PreviewTaskPublisher(input,submit)),
    Effect.provideService(GoogleAccessToken, {get: Effect.succeed("synthetic"), invalidate: () => Effect.void}),
  ));
  assert.equal(submitted.length, 1);
  const [{ name, httpRequest }] = submitted;
  const queue = name.split("/queues/")[1].split("/")[0];
  assert.equal(queue, resources.queues[topic]);
  return { queue, target: httpRequest.url, httpRequest };
}

export async function cacheDeployment(mock, options, signer) {
  const binding = await readPreviewCacheBinding(options);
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
  const worker = previewCacheTask({
    ...binding, databaseUrl,
    env: { ...runtime("tasks-worker"), WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: origin },
  }, {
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
  });
  const status = async response => (await Effect.runPromise(response)).status;
  return {
    expired:events.calls, sent, minted, origin, generation,
    publish: role => enqueue({ role, expected, databaseUrl, env:runtime(role) },resources),
    receive: request => status(receive(request)),
    lastCallback: other => replay(other),
    deliver: async ({ queue, httpRequest }, { rewriteRoute = false } = {}) => {
      const { oidcToken, url, body, httpMethod } = httpRequest;
      const headers = new Headers(httpRequest.headers);
      const token = await signer.sign({email:oidcToken.serviceAccountEmail, audience:oidcToken.audience});
      headers.set("authorization","Bearer " + token);
      headers.set("x-cloudtasks-queuename", rewriteRoute ? resources.queues[topic] : queue);
      if (rewriteRoute) headers.set(previewGenerationHeader,generation);
      return status(worker(new Request(url, {method:httpMethod,headers,body:Buffer.from(body,"base64")})));
    },
  };
}
