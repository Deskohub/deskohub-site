// Protected main only. Each operation starts a fresh request and stops at
// its named phase. There is no default provider, CLI or automatic retry.
import * as Redacted from "effect/Redacted";
import { initialRecordAccess, provisionInitialRecord } from "./initial-preview-installation.mjs";
import { initialRuntimeRecord } from "./preview-runtime-record.ts";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { inspectPreviewSandbox } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.mjs";
import { createPreviewFoundation } from "./preview-foundation-creation.ts";
import { createInitialPublishers } from "./preview-publishing-creation.ts";
import { createInitialPreviewServices } from "./preview-initial-service-creation.ts";
import { registerInitialPreviewServices, registerPreviewProvision } from "./preview-provision.ts";
import { probeInitialPreview } from "./preview-readiness.ts";
import { requestedPreview } from "./requested-preview.mjs";

const sandboxReady = async ({ accessToken, request }) =>
  (await inspectPreviewSandbox({ accessToken, request })).state === "verified";

async function prepare(controller) {
  const plan = await controller.planRollout();
  if (plan.state !== "planned") return plan;
  const prepared = await controller.prepareProvision(plan);
  if (prepared.state !== "prepared") return prepared;
  if (prepared.action !== "create") return refuse("initial-provision-required");
  const registration = await registerPreviewProvision(prepared);
  if (registration?.action !== "create") return refuse("rollout-unverified");
  const checkpoint = await controller.beginFoundation(prepared);
  if (checkpoint.state !== "prepared") return checkpoint;
  return { state: "ready", prepared, checkpoint };
}

async function apply(current, stage) {
  const { requested, scope, stillRequested } = current;
  const { accessToken, request } = scope;
  const { checkpoint } = stage;
  if (!stillRequested()) return refuse("request-stale");
  const receipt = await createPreviewFoundation({
    prNumber: Number(requested.pr_number),
    accessToken: Redacted.make(accessToken),
    request,
    authorize: async (logicalId) =>
      await checkpoint.beforeWrite(logicalId) && stillRequested(),
  });
  if (!receipt || !await sandboxReady(scope)) return refuse("foundation-unconfirmed");
  const target = { pr_number: requested.pr_number, head_sha: requested.head_sha };
  return { state: "applied", receipt, target };
}

async function confirmFoundation({ stillRequested }, { checkpoint }, { receipt, target }) {
  const confirmed = await checkpoint.confirm(receipt);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("foundation-unconfirmed");
  return { state: "foundation-created", ...target };
}

async function initializeFoundationSecrets({ stillRequested }, { prepared, checkpoint }, { receipt }) {
  if (!stillRequested()) return refuse("request-stale-after-create");
  const pin = await checkpoint.prepareFoundationSecrets(receipt);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (pin.state !== "pinned") return pin;
  const services = await registerInitialPreviewServices(prepared, pin.database);
  return services ? pin : refuse("foundation-unconfirmed");
}

async function confirmFoundationSecrets(current, stage, applied) {
  const pin = await initializeFoundationSecrets(current, stage, applied);
  if (pin.state !== "pinned") return pin;
  const confirmed = await pin.recheck();
  if (!current.stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("foundation-unconfirmed");
  return { state: "database-initialized", ...applied.target };
}

async function applyServices(current, stage, applied, frontend) {
  const { scope, stillRequested } = current;
  const pin = await initializeFoundationSecrets(current, stage, applied);
  if (pin.state !== "pinned") return pin;
  const initial = frontend.installed && await provisionInitialRecord({
    current, prepared: stage.prepared, pin, access:frontend.access,
  });
  if (frontend.installed && !initial) return refuse("deployment-binding-unverified");
  const checkpoint = frontend.installed ? initial.controller : await pin.beginServices();
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (checkpoint.state !== "prepared") return checkpoint;
  if (!frontend.installed) {
    // The standalone service simulation uses a fixture-only handoff.
    const bytes = await initialRuntimeRecord(stage.prepared, pin.database, checkpoint.deploymentOrigin);
    const { acceptRuntimeBinding } = frontend;
    if (!bytes || !stillRequested() || await acceptRuntimeBinding(bytes) !== true) return refuse("services-unconfirmed");
  }
  if (!stillRequested()) return refuse("request-stale-after-create");
  const receipt = await createInitialPreviewServices({
    prepared: stage.prepared,
    database: pin.database,
    receipt: applied.receipt,
    accessToken: Redacted.make(scope.accessToken),
    request: scope.request,
    authorize: async (id, evidence, owned) =>
      await checkpoint.beforeWrite(id, evidence) && (!initial || await initial.pending(owned)) && stillRequested(),
  });
  const probe = receipt && await checkpoint.prepareProbe(receipt);
  const record=probe && initial && await initial.admit(receipt,probe);
  if (probe && initial && !record) return refuse("deployment-binding-unverified");
  return confirmServices({ current, probe, frontend, record, receipt, prepared: stage.prepared,
    database: pin.database, target: applied.target });
}

// A caller cannot supply a previous proof or a continuation. Only the
// protected first-publishing entry point selects the extra phase.
async function confirmServices({ current, probe, frontend, record, receipt, prepared, database, target }) {
  const { stillRequested } = current;
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!probe) return refuse("services-unconfirmed");
  const generation = await probeInitialPreview(prepared, database, probe.deploymentOrigin, frontend.send);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!generation || (record && !await record.settled(receipt.generations))) return refuse("services-unconfirmed");
  if (frontend.publishing) {
    return publish({ current, serviceProbe: probe, prepared, database, target, generation, record, send: frontend.send });
  }
  const verified = await probe.recheck() && (!record || await record.settled(receipt.generations));
  if (!stillRequested()) return refuse("request-stale-after-create");
  return verified ? { state: "services-created", ...target } : refuse("services-unconfirmed");
}

async function publish({ current, serviceProbe, prepared, database, target, generation, record, send }) {
  const { stillRequested, scope } = current;
  const stage = await serviceProbe.beginPublishing();
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!stage) return refuse("services-unconfirmed");
  const result = await createInitialPublishers({
    prepared, database, generations: stage.generations, queuePolicies: stage.queuePolicies,
    accessToken: Redacted.make(scope.accessToken),
    request: scope.request,
    authorize: async (id, progress, owned) => await stage.beforeWrite(id, progress) &&
      (!record || await record.pending(owned)) && stillRequested(),
  });
  const probe = result && await stage.prepareProbe(result);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!probe || (record && !await record.settled(result.generations))) return refuse("publishing-unconfirmed");
  const after = await probeInitialPreview(prepared, database, probe.deploymentOrigin, send);
  const confirmed = after === generation && await probe.recheck() && (!record || await record.settled(result.generations));
  if (!stillRequested()) return refuse("request-stale-after-create");
  return confirmed ? { state: "publishing-configured", ...target } : refuse("publishing-unconfirmed");
}

async function create(input, finish, frontend) {
  const current = await requestedPreview(input);
  if (current.state !== "requested") return current;
  if (frontend?.installed && !frontend.access) return refuse("runtime-unconfigured");
  if (frontend && typeof frontend.send !== "function") return refuse("probe-unconfigured");
  if (frontend && !frontend.installed && typeof frontend.acceptRuntimeBinding !== "function") return refuse("runtime-unconfigured");
  if (!await sandboxReady(current.scope)) return refuse("sandbox-unverified");
  const stage = await prepare(current.controller);
  if (stage.state !== "ready") return stage;
  const result = await apply(current, stage);
  return result.state === "applied" ? finish(current, stage, result, frontend) : result;
}

export const createRequestedFoundation = (input) =>
  create(input, confirmFoundation).catch(() => refuse("foundation-unconfirmed"));

export const createRequestedFoundationAndDatabase = (input) =>
  create(input, confirmFoundationSecrets).catch(() => refuse("foundation-unconfirmed"));

// Protected continuation only. No CLI, workflow, activation or automatic
// recovery. The queues stay in draining mode even on success.
export async function createRequestedInitialServices(input) {
  try {
    return await create(input, applyServices, { acceptRuntimeBinding: input?.acceptRuntimeBinding, send: input?.sendFrontend });
  } catch {
    return refuse("services-unconfirmed");
  }
}

// Still offline. Configuring the direct grants never sends a task, enables
// request routing, reports status or dispatches an E2E run.
export async function createRequestedPublishingPreview(input) {
  try {
    return await create(input, applyServices, { acceptRuntimeBinding: input?.acceptRuntimeBinding, send: input?.sendFrontend, publishing: true });
  } catch {
    return refuse("publishing-unconfirmed");
  }
}

// A protected first deployment uses only the installation path. It cannot
// select a handoff, supply a precomputed approval or resume an old stage.
async function install(input,publishing) {
  try {
    const access=initialRecordAccess(input);
    return await create(input,applyServices,{installed:true,access,send:access?.send,publishing});
  } catch {
    return refuse("deployment-binding-unverified");
  }
}

export const createInstalledServices = input => install(input,false);
export const createInstalledPreview = input => install(input,true);
