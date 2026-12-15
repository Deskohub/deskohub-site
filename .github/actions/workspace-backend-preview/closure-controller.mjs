// Protected, read-only dispatch. The approval record supplies the branch.
// A lease sample cannot stop publishers or authorize resource removal.
import { isDeepStrictEqual } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { verifyPreviewRun } from "./build-authority.mjs";
import { decimalPattern } from "./build-record.mjs";
import { observePreviewClosure, observePreviewDrain, observeQueueGrantRemoval } from "./closure-inventory.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";
import { accessTokenPattern, isString, unknown } from "./inventory-evidence.mjs";
import { projectIdPattern, repository } from "./target.mjs";

async function inspect(options, observe) {
  try {
    const { request, connectCoordinator, workflowId, neonProjectId, approvalAccessToken, sandboxAccessToken } = options;
    const { env, credentials } = structuredClone({ env: options.env, credentials: options.credentials });
    const { GH_TOKEN: githubToken, NEON_API_KEY: neonAccessToken } = credentials;
    requireTrustedContext(env);
    const readLease = createLeaseReader(connectCoordinator);
    if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_RUN_ATTEMPT !== "1" ||
        !isString(env.PR_NUMBER) || !isString(env.HEAD_SHA) ||
        ![env.GITHUB_RUN_ID, workflowId].every((id) => isString(id) && decimalPattern.test(id)) ||
        !isString(neonProjectId) || !projectIdPattern.test(neonProjectId) ||
        typeof request !== "function" || !readLease ||
        ![githubToken, neonAccessToken, approvalAccessToken, sandboxAccessToken].every(
          (token) => isString(token) && accessTokenPattern.test(token)
        )) return unknown("controller-unconfigured");

    const record = await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
    const desired = resolveClosureTarget({
      record, prNumber: env.PR_NUMBER, headSha: env.HEAD_SHA, neonProjectId,
    });
    if (!desired) return unknown("approval-unverified");

    const verify = () => verifyPreviewRun({
      env, desired, workflowId, githubToken, request,
      readLease,
    });
    const claim = await verify();
    if (!claim) return unknown("controller-unverified");
    const result = await observe({
      desired, expectedRecord: record, workflowId, githubToken, request,
      approvalAccessToken, sandboxAccessToken, neonProjectId, neonAccessToken,
      vercelCredentials: credentials,
    });
    const current = await verify();
    // Never silence an incident because the run lost its lease during the scan.
    if (result.state === "alert") return result;
    return isDeepStrictEqual(current, claim) ? result : unknown("controller-changed");
  } catch {
    return unknown("controller-unverified");
  }
}

// The caller cannot switch the PR state check through dispatch options.
export const inspectClosedPreview = (options) => inspect(options, observePreviewClosure);
export const inspectPreviewDrain = (options) => inspect(options, observePreviewDrain);
export const planQueueGrantRemoval = (options) => inspect(options, observeQueueGrantRemoval);
