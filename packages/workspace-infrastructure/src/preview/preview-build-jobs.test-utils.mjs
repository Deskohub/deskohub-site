// Reconstruct each protected job's inputs from its own view of the dispatch.
import { readBuildReceipt } from "../../../../.github/actions/workspace-backend-preview/build-receipt.mjs";

export const receiptForJob = (output, kind, { workflowId, env }, desired) =>
  readBuildReceipt(output, {
    kind, workflowId, desired,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    workflowSha: env.GITHUB_WORKFLOW_SHA,
  });
