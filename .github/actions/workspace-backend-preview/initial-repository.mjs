// A confirmed missing repository is distinct from a missing image tag.
// Inspect only under a protected approval. This result cannot claim a
// build, create anything or stand in for the later provider checks.
import { isDeepStrictEqual } from "node:util";
import { readBuildRecord } from "./build-record.mjs";
import { verifyPreviewFrontendFederation } from "./frontend-access.mjs";
import { observeEmptyPreview } from "./initial-provision.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { checkProjectQueueAccess } from "./project-grants.mjs";
import { observePreviewQueues } from "./queue-inventory.mjs";
import { observePreviewImageRepository } from "./registry-policy.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";

export async function inspectInitialRepository({ sandbox, context, workflowId, discover }) {
  const { desired, approval, stillCurrent } = context;
  const build = () => readBuildRecord({ ...sandbox, workflowId });
  const idle = await build();
  if (idle?.claim !== null) return refuse("build-unverified");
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
  if ((await observePreviewImageRepository(sandbox)).state !== "absent") return refuse("registry-unverified");
  if (!isDeepStrictEqual(idle, await build())) return refuse("build-changed");
  if (!await stillCurrent()) return refuse("checkpoint-stale");
  return { state: "repository-required" };
}
