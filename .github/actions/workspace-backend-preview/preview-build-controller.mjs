// The protected workflow owns these dependencies. Only the upload identifiers
// cross back from the isolated runner. No workflow instantiates this yet.
import { readPreviewApprovals } from "./approval-record.mjs";
import { prepareBuildHandoff } from "./build-inputs.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { claimPreviewBuild, preparePreviewBuild, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { accessTokenPattern } from "./inventory-evidence.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { previewBindingReader } from "./provider-discovery.mjs";
import { previewProviderInventory } from "./provider-inventory.mjs";
import { verifyPreviewRegistry } from "./registry-policy.mjs";
import { planPreviewRollout } from "./rollout-plan.mjs";
import { publishUploadedImage } from "./upload-publication.mjs";

// Bind one dispatch. Keep the receipt on trusted main across jobs. Each gate
// rechecks the live PR, named reviewer, approval record and coordinator row.
export function createPreviewBuildController({
  env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
  approvalAccessToken, connectCoordinator, crane, neonProjectId,
} = {}) {
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || typeof readPr !== "function" ||
      typeof request !== "function" || typeof approvalAccessToken !== "string" ||
      !accessTokenPattern.test(approvalAccessToken)) return undefined;

  const context = {
    ...structuredClone({ env, requested, credentials }),
    workflowId, request, readPr, sandboxAccessToken,
    readLease,
    readApprovals: () => readPreviewApprovals({ accessToken: approvalAccessToken, request }),
  };
  return {
    planRollout: () => planRollout(context, neonProjectId).catch(() => refuse("rollout-unverified")),
    claim: () => claimPreviewBuild(context),
    async beforeBuild(receipt) {
      const checkpoint = await verifyPreviewBuildCheckpoint({ ...context, phase: "build", receipt });
      if (checkpoint.state !== "verified") return checkpoint;
      const output = prepareBuildHandoff(checkpoint.inputs);
      return output
        ? { state: "verified", phase: "build", output }
        : { state: "refused", reason: "build-inputs-invalid" };
    },
    publish: (receipt, upload) => publishUploadedImage({ ...context, receipt, upload, crane }),
  };
}

const refuse = (reason) => ({ state: "refused", reason });

// The same read-only path handles an existing image and a newly released
// publication. Neither a publication receipt nor an earlier plan is evidence.
async function planRollout(options, neonProjectId) {
  const { request, workflowId, sandboxAccessToken: accessToken } = options;
  const discover = previewBindingReader({ credentials: options.credentials, neonProjectId, request });
  if (!discover) return refuse("discovery-unconfigured");
  const context = await preparePreviewBuild(options);
  if (context.refusal) return context.refusal;
  const { desired, approval, approvals, credentials, requested, initial } = context;
  if (approval.neon_project_id !== neonProjectId) return refuse("approval-unverified");

  const sandbox = { desired, accessToken, request };
  if (!(await verifyPreviewRegistry(sandbox))) return refuse("registry-unverified");
  const inventory = previewProviderInventory({
    approvals, credentials, sandboxAccessToken: accessToken, buildWorkflowId: workflowId, request,
  });
  const plan = await planPreviewRollout({ requested, live: initial, inventory });
  if (plan.state !== "planned") return plan;

  // The exact approved deployment can still exist after a newer deployment
  // supersedes it. Rediscover the current binding before returning a plan.
  const current = await discover(desired);
  if (!current || current.vercel_deployment_id !== approval.vercel_deployment_id ||
      current.neon_branch_id !== approval.neon_branch_id ||
      plan.deployment_id !== current.vercel_deployment_id ||
      plan.database_branch_id !== current.neon_branch_id) return refuse("binding-changed");
  if (!(await verifyPreviewRegistry(sandbox))) return refuse("registry-unverified");
  const record = await readBuildRecord({ ...sandbox, workflowId });
  if (record?.claim !== null || record.generation !== plan.build_generation) return refuse("build-changed");
  if (!(await context.stillCurrent())) return refuse("checkpoint-stale");
  return plan;
}
