// The protected workflow owns these dependencies. Only the upload identifiers
// cross back from the isolated runner. No workflow instantiates this yet.
import { readPreviewApprovals } from "./approval-record.mjs";
import { prepareBuildHandoff } from "./build-inputs.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { claimPreviewBuild, planRollout, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { accessTokenPattern, refuse } from "./inventory-evidence.mjs";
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
