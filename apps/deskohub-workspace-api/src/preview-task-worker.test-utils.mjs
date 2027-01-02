import { startPreviewTestServer } from "./preview-service-server.test-utils.ts";
import assert from "node:assert/strict";
import { previewDatabaseEndpoint, previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewApplicationSettingsVariable } from "@deskohub/workspace-cloud-run/preview-application-settings";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Layer, Logger, Redacted } from "effect";
import { host } from "../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { installedDatabaseValue, installedSettingsValue } from "../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  pilotCallbackOriginVariable, previewCallbackOriginFingerprint, previewCallbackOriginFingerprintVariable,
  previewQueueGrantProps, previewQueueTopics, previewServiceAccounts, previewEnvironmentSecretId, previewSandboxProjectNumber, sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { resolvePreviewFeatureFlags } from "./preview-release-settings.test-utils.ts";
import { previewServiceHost } from "./preview-service-host.ts";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewCacheReceiver } from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.ts";
import {
  frontendEnv, makeGoogleSigner, recordingExpiry,
} from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.test-utils.ts";
import { StandaloneFeatureFlagSourcesLayer } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { GoogleAccessToken } from "@deskohub/workspace-backend/shared/backend/google-cloud/google-access-token";
import { PreviewTaskPublisher } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publisher";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { previewApplicationConsumers } from "./preview-application-consumers.ts";
import { makeSyntheticDependencies } from "./preview-application-consumers.test-utils.ts";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { readPreviewRuntimeRecord } from "@deskohub/workspace-infrastructure/src/preview/preview-runtime-binding.mjs";
import { revisionEnvironment } from "@deskohub/workspace-infrastructure/src/preview/preview-frontend.test-utils.ts";
import { runtimeRecordSandboxMeta } from "@deskohub/workspace-infrastructure/src/preview/runtime-record-sandbox.test-utils.mjs";
import { connectionsFor } from "@deskohub/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs";

export const signTasks = makeGoogleSigner;
const cache = "workspace-cache-invalidation";
const invalidation = { tags: ["workspace-availability-tables"], paths: ["/en-US/faq"] };

// Capture the actual Cloud Tasks envelope. The queue determines the signing
// account and audience from that envelope, independently of the worker.
export function simulatedTasks(resources, { rememberNames = false, queues, publisher } = {}) {
  const names = new Set();
  const duplicates = [];
  const submitted = [];
  const submit = Object.assign(async (url, init) => {
    const { task } = JSON.parse(await new Response(init.body).text());
    assert.equal(init.method, "POST");
    assert.equal(String(url), "https://cloudtasks.googleapis.com/v2/" + task.name.split("/tasks/")[0] + "/tasks");
    // The shutdown suite reads this same queue through the provider inventory.
    // Authorization is checked on every send, even a replay of a known name.
    const queue = task.name.split("/tasks/")[0];
    if (queues) {
      const topic = previewQueueTopics.find(item => resources.queues[item] === queue.split("/").at(-1));
      assert.ok(topic);
      const grant = previewQueueGrantProps(resources, topic, publisher);
      if (grant.name !== queue || !queues.holds(grant)) {
        return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 });
      }
    }
    if (rememberNames) {
      if (names.has(task.name)) {
        duplicates.push(task.name);
        return Response.json({ error: { status: "ALREADY_EXISTS" } }, { status: 409 });
      }
      names.add(task.name);
    }
    if (queues) {
      const waiting = queues.tasks.get(queue)?.tasks ?? [];
      queues.tasks.set(queue, { tasks: [...waiting, task] });
      queues.replays.push({ queue, publisher, send: () => submit(url, { method: "POST", body: JSON.stringify({ task }) }) });
    }
    submitted.push(task);
    return Response.json({});
  }, { preconnect: globalThis.fetch.preconnect });
  const take = topic => {
    assert.equal(submitted.length, 1);
    const { name, httpRequest } = submitted.shift();
    const queue = name.split("/queues/")[1].split("/")[0];
    assert.equal(queue, resources.queues[topic]);
    assert.ok(name.startsWith(
      `projects/${resources.project}/locations/${resources.region}/queues/${queue}/tasks/`
    ));
    return { topic, queue, target: httpRequest.url, httpRequest };
  };
  return { submit, submitted, take, duplicates };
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

// Exercise the application publisher inside the API request context. No
// payment or checkout provider participates in this synthetic mutation.
function publicationRoutes(orderId) {
  return path => HttpRouter.add("POST", path,
    paidFulfillmentTopic.publish({ orderId }).pipe(
      Effect.provide(ConfiguredCloudTasksPublisher),
      Effect.match({
        onFailure: () => HttpServerResponse.empty({ status:503 }),
        onSuccess: () => HttpServerResponse.empty({ status:204 }),
      })
    )
  );
}

// Read each mounted value as the service account on this particular
// revision. The frontend and the migration use separate connections.
function mountedSettings(mock, resources, revision, role) {
  const account = resources.service_accounts[previewServiceAccounts[role].runtime];
  assert.equal(revision.serviceAccount, account);
  const read = (variable, purpose, resolve) => {
    const pins = revision.containers[0].env.filter(({name}) => name === variable);
    assert.equal(pins.length, 1);
    assert.equal(Object.hasOwn(pins[0], "value"), false);
    const pin = pins[0].valueSource.secretKeyRef;
    const secret = previewEnvironmentSecretId(resources.environment_id, purpose);
    assert.equal(pin.version, "1");
    assert.equal(pin.secret.includes("/") ? sandboxSecretIdFromName(pin.secret) : pin.secret, secret);
    const container = mock.sandbox.secrets.get(`projects/${previewSandboxProjectNumber}/secrets/${secret}`);
    const value = resolve(container, account);
    if (!value) throw new Error("Missing mounted preview setting");
    return value;
  };
  const database = read("DATABASE_URL", "database", installedDatabaseValue);
  if (role === "scheduler-worker") {
    assert.equal(revision.containers[0].env.some(({ name }) => name === previewApplicationSettingsVariable), false);
    return { DATABASE_URL: database };
  }
  return {
    DATABASE_URL: database,
    [previewApplicationSettingsVariable]: read(previewApplicationSettingsVariable, "settings", installedSettingsValue),
  };
}

export async function publishedRuntime(mock,options,installation) {
  const probed = await readPreviewRuntimeRecord(options);
  assert.ok(probed);
  const installed = runtimeRecordSandboxMeta(installation);
  const record = installed ? installation.runtime.frontend() : probed;
  if (installed) {
    assert.equal(installed.sandbox, mock);
    assert.deepEqual(record, probed);
  }
  const binding = decodePreviewEnvironmentBinding(record);
  assert.ok(binding);
  const { expected, deployment } = binding;
  const { prNumber, commitSha } = expected;
  const { generation, desired: { resources } } = previewProofIdentity(expected);
  const databaseUrl = connectionsFor(prNumber).pooled;
  const origin = "https://" + host(prNumber,commitSha);
  assert.equal(deployment.origin, origin);
  const runtime = role => {
    assert.ok(Object.hasOwn(previewServiceAccounts, role));
    const records = [...mock.running.values()].filter(({revision}) =>
      revision.service.endsWith("/" + resources.services[role]));
    assert.equal(records.length, 1);
    const { revision } = records[0];
    const env = revisionEnvironment(revision, name=>{
      if (installed) {
        const account = previewServiceAccounts[role].runtime;
        const stored = account === "api"
          ? installation.runtime.api(name)
          : installation.runtime.worker(name);
        if (!stored) return;
        assert.equal(name, installation.identity.version);
        assert.deepEqual(stored, record);
        assert.deepEqual(stored, probed);
        return stored;
      }
      const stored=mock.recordVersions.get(name);
      assert.deepEqual(stored,record);
      if(!installation)return stored;
      assert.equal(installation.name,name);
      assert.deepEqual(installation.bytes,stored);
      return installation.bytes;
    });
    const settings = mountedSettings(mock, resources, revision, role);
    assert.ok(previewDatabaseEndpoint(settings.DATABASE_URL) === expected.databaseEndpoint);
    return { ...env, ...settings };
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

// Keep the full application's request logs in the test process.
function previewTestHandler(routes) {
  const quiet = Logger.layer([]);
  return HttpRouter.toWebHandler(
    routes.pipe(Layer.provide(quiet), HttpRouter.provideRequest(quiet)),
    { disableLogger: true }
  );
}

// Keep routing-only tests in memory. The actual checkout crosses the socket
// between the simulated frontend and each installed revision.
export async function installedHandler(env, providers, publication, useHttp) {
  if (useHttp) {
    return startPreviewTestServer(
      env,
      { ...providers, publication }
    );
  }
  return previewTestHandler(previewServiceHost(
    { role: env.WORKSPACE_SERVICE_ROLE, databaseUrl: Redacted.make(env.DATABASE_URL), env, ...providers },
    publication
  ));
}

const coworkPassesGate = CoworkPassesReleaseGateForRun.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

export async function taskWorker(mock, options, signer, startFrontend, installation, activation = {}) {
  const {expected,deployment,record,env,databaseUrl,origin,generation,resources,fingerprint,runtime}=await publishedRuntime(mock,options,installation);
  const { paidFulfillment, reservationHoldCleanup, external, expiryFailure } = activation;
  const featureFlags = resolvePreviewFeatureFlags(activation, record);
  const events = recordingExpiry(expiryFailure);
  const { submit, submitted, take } = simulatedTasks(resources, {
    queues: activation.queues, publisher: "worker",
  });
  const tokens = [];
  const publication = role => startFrontend && ({
    access: {
      get: Effect.sync(() => { tokens.push(role); return "synthetic"; }),
      invalidate: () => Effect.void,
    },
    transport: submit,
  });
  const orderId = crypto.randomUUID();
  const apiEnv = startFrontend && runtime("api");
  const api = startFrontend && HttpRouter.toWebHandler(previewServiceHost({
    role: "api", env: apiEnv, databaseUrl: Redacted.make(apiEnv.DATABASE_URL),
    apiRoutes: publicationRoutes(orderId),
    ...(featureFlags ? { featureFlags } : {}),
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
  // Transport-only fixtures exercise arbitrary message bodies. The installed
  // frontend path uses the same topic handlers as the application routes.
  const application = startFrontend && makeSyntheticDependencies({ invalidateOnWrite: true });
  const handlers = application && previewApplicationConsumers({
    ...application.dependencies,
    ...(paidFulfillment && { paidFulfillment }),
    ...(reservationHoldCleanup && { reservationHoldCleanup }),
  });
  const deliveries = [];
  const coworkPasses = [];
  const consumers = Object.fromEntries(previewQueueTopics.filter(topic => topic !== cache).map(topic =>
    [topic, (delivery, mode) => Effect.gen(function* () {
      assert.equal(delivery.topic, topic);
      deliveries.push({topic, mode, payload: delivery.payload});
      const open = yield* CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(coworkPassesGate)
      );
      coworkPasses.push({ topic, open });
      return handlers ? yield* handlers[topic](delivery, mode) : { _tag:"Handled" };
    })]));
  const providers = {
    ...(external && { external }),
    ...(featureFlags ? { featureFlags } : {}),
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
  };
  const worker = await installedHandler(
    runtime("tasks-worker"), providers, publication("tasks-worker"), Boolean(paidFulfillment)
  );
  const { handler } = worker;
  const dispose = () => Promise.all([worker.dispose(), api?.dispose()]);
  const publish = (role, topic = cache, message = invalidation, refuse = false) =>
    {
      const env = runtime(role);
      return enqueue({ role, expected, databaseUrl: Redacted.make(env.DATABASE_URL), env }, resources, topic, message, refuse);
    };
  const status = async response => (await Effect.runPromise(response)).status;
  return {
    listener:worker.listener, api, frontend, take, tokens, pending:submitted, orderId, application:application?.state,
    expired:events.calls, sent, minted, origin, generation, fingerprint,
    deliveries, coworkPasses, featureFlags, dispose, publish, refused:(role, topic, message) => publish(role, topic, message, true),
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
