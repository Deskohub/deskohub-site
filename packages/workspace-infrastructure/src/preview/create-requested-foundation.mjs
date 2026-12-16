// Explicit, protected-main operation only. No default provider, deployment
// entry point, service creation or automatic retry. Only the explicit
// database operation can ask Neon for a connection after a fresh create.
import * as Redacted from "effect/Redacted";
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { inspectPreviewSandbox } from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.mjs";
import { createPreviewFoundation } from "./preview-foundation-creation.ts";
import { registerInitialPreviewServices, registerPreviewProvision } from "./preview-provision.ts";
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

async function confirmDatabase({ stillRequested }, { prepared, checkpoint }, { receipt, target }) {
  if (!stillRequested()) return refuse("request-stale-after-create");
  const pin = await checkpoint.prepareDatabase(receipt);
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (pin.state !== "pinned") return pin;
  const services = await registerInitialPreviewServices(prepared, pin.database);
  const confirmed = services && await pin.recheck();
  if (!stillRequested()) return refuse("request-stale-after-create");
  if (!confirmed) return refuse("database-unconfirmed");
  return { state: "database-initialized", ...target };
}

async function create(input, finish) {
  const current = await requestedPreview(input);
  if (current.state !== "requested") return current;
  if (!await sandboxReady(current.scope)) return refuse("sandbox-unverified");
  const stage = await prepare(current.controller);
  if (stage.state !== "ready") return stage;
  const result = await apply(current, stage);
  return result.state === "applied" ? finish(current, stage, result) : result;
}

export const createRequestedFoundation = (input) =>
  create(input, confirmFoundation).catch(() => refuse("foundation-unconfirmed"));

export const createRequestedFoundationAndDatabase = (input) =>
  create(input, confirmDatabase).catch(() => refuse("database-unconfirmed"));
