// A synthetic sandbox of closed previews part way through delivery
// teardown. Every value is a stub; nothing here reaches Google.
import {
  previewDeliverySteps,
  previewQueueLogicalIds,
  previewSandboxProjectNumber,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { foundationSandbox } from "./foundation.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { accessToken, now } from "./queue.test-utils.mjs";

const project = "deskohub-workspace-sandbox";
export const policyEtags = Object.freeze({
  account: "AgME",
  invocationRetired: "BwQ=",
  access: "BwY=",
  accessRetired: "BwM=",
  settingsAccess: "Bwg=",
  settingsAccessRetired: "BwI=",
});

const notFound = () => Response.json({ error: { code: 404, status: "NOT_FOUND", message: "gone" } }, { status: 404 });

export const versionFor = (desired) => ({
  name: `projects/${previewSandboxProjectNumber}/secrets/${desired.environment_id}-database/versions/1`,
  createTime: "2026-12-15T10:38:00Z", state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
  etag: '"version-one"', clientSpecifiedPayloadChecksum: true,
});

export const settingsVersionFor = (desired) => ({
  name: `projects/${previewSandboxProjectNumber}/secrets/${desired.environment_id}-settings/versions/1`,
  createTime: "2026-12-15T10:39:00Z", state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
  etag: '"settings-one"', clientSpecifiedPayloadChecksum: true,
});

export const createdFor = (desired) => {
  const { createTime, etag } = versionFor(desired);
  return { version: "1", createTime, etag };
};

export const settingsCreatedFor = (desired) => {
  const { createTime, etag } = settingsVersionFor(desired);
  return { version: "1", createTime, etag };
};

/**
 * Previews that each completed their drain: no queue row, queue or publisher
 * remains, both admission grants are gone, and the worker services and
 * their invoker grants still stand. `retire` then applies delivery steps.
 */
export const deliverySandbox = (desireds) => {
  const world = foundationSandbox();
  const { queues } = world;
  const calls = [];
  const hooks = [];
  const previews = new Map();

  for (const desired of desireds) {
    const deployment = world.deploy(desired);
    const key = (id) => previewStateKey(desired.environment_id, id);
    for (const id of Object.values(previewQueueLogicalIds)) queues.objects.delete(key(id));
    for (const name of Object.values(desired.resources.queues)) {
      queues.queues.delete(`projects/${project}/locations/europe-west1/queues/${name}`);
    }
    for (const id of [...Object.values(previewServiceLogicalIds),
      previewServiceInvokerLogicalIds["tasks-worker"], previewServiceInvokerLogicalIds["scheduler-worker"]]) {
      queues.putObject(key(id), { kind: "resource", logicalId: id, status: "created" });
    }
    deployment.settings.live.createTime = "2026-11-30T00:01:00Z";
    deployment.settings.live.etag = '"settings-container-etag"';
    deployment.settings.row.attr.createTime = deployment.settings.live.createTime;
    deployment.settings.row.attr.etag = deployment.settings.live.etag;
    queues.putObject(deployment.settings.key, deployment.settings.row);

    deployment.accessPolicy.version = 1;
    deployment.accessPolicy.etag = policyEtags.access;
    deployment.settingsPolicy.version = 1;
    deployment.settingsPolicy.etag = policyEtags.settingsAccess;
    previews.set(desired.environment_id, {
      desired, deployment, completed: [], version: versionFor(desired), settingsVersion: settingsVersionFor(desired),
      options: { desired, accessToken, request: (input, init) => request(input, init), now },
    });
  }

  /** Apply each canonical step in order through `afterStep`, as Alchemy and the controller would. */
  const retire = (desired, afterStep) => {
    const preview = previews.get(desired.environment_id);
    const key = (id) => previewStateKey(desired.environment_id, id);
    if (afterStep === null) return preview;
    const accounts = desired.resources.service_accounts;
    for (const step of previewDeliverySteps.slice(preview.completed.length)) {
      for (const { logicalId, parents } of step.rows) {
        queues.objects.delete(key(logicalId));
        // Alchemy rewrites every surviving parent that lost a dependent.
        for (const parent of parents) {
          const object = queues.objects.get(key(parent));
          if (object) queues.putObject(key(parent), object.body);
        }
      }
      if (step.id === "database-access") {
        preview.deployment.accessPolicy.bindings = [];
        preview.deployment.accessPolicy.etag = policyEtags.accessRetired;
      }
      if (step.id === "database-secret") world.secrets.delete(preview.deployment.secret.live.name);
      if (step.id === "settings-access") {
        preview.deployment.settingsPolicy.bindings = [];
        preview.deployment.settingsPolicy.etag = policyEtags.settingsAccessRetired;
      }
      if (step.id === "settings-secret") world.secrets.delete(preview.deployment.settings.live.name);
      if (step.id === "tasks-invocation") {
        queues.invokerPolicies.set(accounts["tasks-invoker"], { version: 1, etag: policyEtags.invocationRetired });
      }
      if (step.kind === "account") {
        world.accounts.delete(`projects/${project}/serviceAccounts/${accounts[step.target]}`);
        queues.invokerPolicies.delete(accounts[step.target]);
      }
      preview.completed.push(step.id);
      if (step.id === afterStep) return preview;
    }
    throw new Error("unknown step");
  };

  const versionForSecret = (secretName) => {
    for (const preview of previews.values()) {
      if (preview.deployment.secret.live.name === secretName) return preview.version;
      if (preview.deployment.settings.live.name === secretName) return preview.settingsVersion;
    }
  };

  const route = (url, init) => {
    if (url.pathname.endsWith(":access") || url.pathname.endsWith("/keys")) throw new Error("forbidden read");
    const path = decodeURIComponent(url.pathname.slice("/v1/".length));
    if (url.hostname === "iam.googleapis.com" && init.method === "GET" && !path.endsWith("/serviceAccounts")) {
      const account = world.accounts.get(path);
      return account ? Response.json(structuredClone(account.live)) : notFound();
    }
    if (url.hostname !== "secretmanager.googleapis.com" || init.method !== "GET" || path.endsWith("/secrets")) return;
    const secretName = path.replace(/(\/versions(\/1)?|:getIamPolicy)$/, "");
    const secret = world.secrets.get(secretName);
    if (!secret) return notFound();
    const version = versionForSecret(secretName);
    if (path.endsWith("/versions")) return Response.json({ versions: [structuredClone(version)] });
    if (path.endsWith("/versions/1")) return Response.json(structuredClone(version));
    if (path.endsWith(":getIamPolicy")) return Response.json(structuredClone(secret.accessPolicy));
    return Response.json(structuredClone(secret.secret.live));
  };

  async function request(input, init = {}) {
    const url = new URL(input);
    calls.push({ url: String(input), method: init.method, init });
    for (const hook of hooks) {
      const replacement = await hook(url, init);
      if (replacement instanceof Response) return replacement;
    }
    return route(url, init) ?? world.request(input, init);
  }

  return { ...world, calls, hooks, previews, retire, request };
};
