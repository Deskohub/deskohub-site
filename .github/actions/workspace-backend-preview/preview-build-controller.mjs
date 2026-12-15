// The protected workflow owns these dependencies. Only the upload identifiers
// cross back from the isolated runner. No workflow instantiates this yet.
import { readPreviewApprovals } from "./approval-record.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { claimPreviewBuild, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { accessTokenPattern } from "./inventory-evidence.mjs";
import { publishUploadedImage } from "./upload-publication.mjs";

// Bind one dispatch. Keep the receipt on trusted main across jobs. Each gate
// rechecks the live PR, named reviewer, approval record and coordinator row.
export function createPreviewBuildController({
  env, requested, credentials, workflowId, request, readPr, sandboxAccessToken,
  approvalAccessToken, connectCoordinator, crane,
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
    claim: () => claimPreviewBuild(context),
    beforeBuild: (receipt) => verifyPreviewBuildCheckpoint({ ...context, phase: "build", receipt }),
    publish: (receipt, upload) => publishUploadedImage({ ...context, receipt, upload, crane }),
  };
}
