// Protected main only. Each operation starts a fresh request and stops at
// its named phase. There is no default provider, CLI or automatic retry.
import * as Redacted from "effect/Redacted";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { inspectPreviewSandbox } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.mjs";
import { createPreviewFoundation } from "./preview-foundation-creation.ts";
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

async function initializeDatabase({ stillRequested }, { prepared, checkpoint }, { receipt }) {
  if (!stillRequested()) return refuse("request-stale-after-create");
  const pin = await checkpoint.prepareDatabase(receipt);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (pin.state !== "pinned") return pin;
  const services = await registerInitialPreviewServices(prepared, pin.database);
  return services ? pin : refuse("database-unconfirmed");
}

async function confirmDatabase(current, stage, applied) {
  const pin = await initializeDatabase(current, stage, applied);
  if (pin.state !== "pinned") return pin;
  const confirmed = await pin.recheck();
  if (!current.stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("database-unconfirmed");
  return { state: "database-initialized", ...applied.target };
}

async function applyServices(current, stage, applied, sendFrontend) {
  const { scope, stillRequested } = current;
  const pin = await initializeDatabase(current, stage, applied);
  if (pin.state !== "pinned") return pin;
  const checkpoint = await pin.beginServices();
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (checkpoint.state !== "prepared") return checkpoint;
  const receipt = await createInitialPreviewServices({
    prepared: stage.prepared,
    database: pin.database,
    receipt: applied.receipt,
    accessToken: Redacted.make(scope.accessToken),
    request: scope.request,
    authorize: async (id, evidence) =>
      await checkpoint.beforeWrite(id, evidence) && stillRequested(),
  });
  const probe = receipt && await checkpoint.prepareProbe(receipt);
  return confirmServices({ stillRequested, probe, sendFrontend, prepared: stage.prepared,
    database: pin.database, target: applied.target });
}

async function confirmServices({ stillRequested, probe, sendFrontend, prepared, database, target }) {
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!probe) return refuse("services-unconfirmed");
  const generation = await probeInitialPreview(prepared, database, probe.deploymentOrigin, sendFrontend);
  const verified = generation && await probe.recheck();
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!verified) return refuse("services-unconfirmed");
  return { state: "services-created", ...target };
}

async function create(input, finish, frontend) {
  const current = await requestedPreview(input);
  if (current.state !== "requested") return current;
  if (frontend && typeof frontend.send !== "function") return refuse("probe-unconfigured");
  if (!await sandboxReady(current.scope)) return refuse("sandbox-unverified");
  const stage = await prepare(current.controller);
  if (stage.state !== "ready") return stage;
  const result = await apply(current, stage);
  return result.state === "applied" ? finish(current, stage, result, frontend?.send) : result;
}

export const createRequestedFoundation = (input) =>
  create(input, confirmFoundation).catch(() => refuse("foundation-unconfirmed"));

export const createRequestedFoundationAndDatabase = (input) =>
  create(input, confirmDatabase).catch(() => refuse("database-unconfirmed"));

// Protected continuation only. No CLI, workflow, activation or automatic
// recovery. The queues stay in draining mode even on success.
export async function createRequestedInitialServices(input) {
  try {
    return await create(input, applyServices, { send: input?.sendFrontend });
  } catch {
    return refuse("services-unconfirmed");
  }
}
