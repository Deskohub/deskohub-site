// A confirmed missing repository is distinct from a missing image tag.
// The read-only report cannot authorize creation. The separate one-use
// checks below keep the first Alchemy deploy under a protected approval.
import { isDeepStrictEqual } from "node:util";
import { readBuildRecord } from "./build-record.mjs";
import { verifyPreviewFrontendFederation } from "./frontend-access.mjs";
import { observeRepositoryImages } from "./image-tags.mjs";
import { observeEmptyPreview } from "./initial-provision.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { checkProjectQueueAccess } from "./project-grants.mjs";
import { observePreviewQueues } from "./queue-inventory.mjs";
import { observePreviewImageRepository } from "./registry-policy.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";

// Both the first build record and its repository require an empty environment.
// During the repository creation Alchemy holds a lease and a creating row.
async function inspectEnvironment({ sandbox, context, discover }, verifyRegistry) {
  const { desired, approval } = context;
  const binding = await discover(desired);
  if (!binding || binding.vercel_deployment_id !== approval.vercel_deployment_id ||
      binding.neon_branch_id !== approval.neon_branch_id || binding.neon_project_id !== approval.neon_project_id) {
    return refuse("binding-changed");
  }
  if (!(await verifyPreviewFrontendFederation(sandbox))) return refuse("frontend-federation-unverified");
  const blocked = await checkProjectQueueAccess(sandbox);
  if (blocked) return blocked;

  const empty = await observeEmptyPreview(sandbox);
  if (empty.state !== "empty") return empty;
  const queues = await observePreviewQueues(sandbox);
  if (!Object.keys(desired.resources.queues).every((topic) => queues[topic]?.state === "absent")) {
    return refuse("preview-not-verified-empty");
  }
  if (await observeRunImageReferences({ ...sandbox, tags: [] }) !== "absent") {
    return refuse("image-references-unverified");
  }

  const changed = await checkProjectQueueAccess(sandbox);
  if (changed) return changed;
  if (!isDeepStrictEqual(binding, await discover(desired))) return refuse("binding-changed");
  if (!await verifyRegistry(sandbox)) return refuse("registry-unverified");
  return { state: "empty", binding };
}

const emptyStage = async (sandbox) => (await observeManagedRegistry(sandbox)).state === "absent";

// Only the explicit first-build operation can inspect an environment without
// a verified idle record. Every repository action still requires one.
export async function inspectBeforeFirstBuild(input) {
  const result = await inspectEnvironment(input, emptyStage);
  if (result.state !== "empty") return result;
  return await input.context.stillCurrent() ? result : refuse("checkpoint-stale");
}

async function inspect(input, verifyRegistry) {
  const { sandbox, workflowId, context } = input;
  const build = () => readBuildRecord({ ...sandbox, workflowId });
  const idle = await build();
  if (idle?.claim !== null) return refuse("build-unverified");
  const result = await inspectEnvironment(input, verifyRegistry);
  if (result.state !== "empty") return result;
  if (!isDeepStrictEqual(idle, await build())) return refuse("build-changed");
  if (!await context.stillCurrent()) return refuse("checkpoint-stale");
  return { ...result, idle };
}

export const observeInitialRepository = (input) => inspect(input, emptyStage);

export async function inspectInitialRepository(input) {
  const inspected = await observeInitialRepository(input);
  return inspected.state === "empty" ? { state: "repository-required" } : inspected;
}

const noRepository = async (sandbox) => (await observePreviewImageRepository(sandbox)).state === "absent";

// Compare both sides of the inventory. A racing upload, a recreated repository
// or a rewritten state row cannot count as confirmation of our empty repository.
const createdRepository = (receipt) => async (sandbox) => {
  const matches = async () => {
    const current = await observeManagedRegistry(sandbox);
    return current.state === "present" && isDeepStrictEqual(current.value, receipt);
  };
  return await matches() && (await observeRepositoryImages(sandbox)).state === "absent" && await matches();
};

export const observeEmptyInitialRepository = (input, receipt) =>
  inspect(input, createdRepository(structuredClone(receipt)));

export async function prepareInitialRepository(input) {
  const original = await inspect(input, emptyStage);
  if (original.state !== "empty") return original;
  const unchanged = async (verify) => isDeepStrictEqual(original, await inspect(input, verify));
  let phase = "ready";
  return Object.freeze({
    state: "prepared",
    async beforeCreate() {
      if (phase !== "ready") return false;
      phase = "consumed";
      if (!await unchanged(noRepository).catch(() => false)) return false;
      phase = "creating";
      return true;
    },
    async confirm(receipt) {
      if (phase !== "creating") return false;
      phase = "consumed";
      return unchanged(createdRepository(structuredClone(receipt))).catch(() => false);
    },
  });
}
