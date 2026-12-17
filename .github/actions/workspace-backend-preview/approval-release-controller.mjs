// Release the branch only after cleanup. Keep its non-secret identity and
// complete evidence digest in a write-once object outside the live ledger.
// An uncertain upload never permits another removal attempt.
import { isDeepStrictEqual } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { retirePreviewApproval } from "./approval-record-write.mjs";
import { inspectApprovalRelease } from "./approval-release-inventory.mjs";
import { readApprovalRelease, unusedApprovalRelease, writeApprovalRelease } from "./approval-release-journal.mjs";
import { approvalReleaseSchema } from "./approval-release-record.mjs";
import { copyDeploymentDispatch, separateDeploymentAccess } from "./deployment-retirement-controller.mjs";
import { unknown } from "./inventory-evidence.mjs";

const refused = () => unknown("approval-release-unverified");
const source = ({env,request,approvalReleaseAccessToken}) => ({
  prNumber:env.PR_NUMBER,headSha:env.HEAD_SHA,request,accessToken:approvalReleaseAccessToken,
});

function dispatch(input) {
  const context = copyDeploymentDispatch(input);
  requireTrustedContext(context.env);
  const {readBranchSettings, verifyExternalCleanup, approvalReleaseAccessToken} = input;
  if (!separateDeploymentAccess(context, approvalReleaseAccessToken) ||
      ![readBranchSettings, verifyExternalCleanup,context.verifyFrontendUnused,context.verifyRegistryUnused,
        context.verifyPublishersStopped].every((fn)=>typeof fn==="function")) return;
  return {...context,readBranchSettings,verifyExternalCleanup,approvalReleaseAccessToken};
}

function releaseEntry({scope,snapshot,permission}, writer = {}) {
  const {approval} = scope;
  const {claim} = snapshot;
  return {
    schema:approvalReleaseSchema, repository_id:claim.repository_id, pr_number:claim.pr_number,
    environment_id:claim.environment_id, head_sha:claim.head_sha, head_ref:approval.head_ref,
    vercel_deployment_id:approval.vercel_deployment_id, neon_project_id:approval.neon_project_id,
    neon_branch_id:approval.neon_branch_id, approval_generation:permission.approval_generation,
    build_generation:permission.build_generation, cloud_generation:permission.cloud_generation,
    plan_generation:permission.plan_generation, cleanup_digest:permission.cleanup_digest,
    workflow_id:claim.workflow_id, run_id:writer.run_id ?? claim.run_id, run_attempt:claim.run_attempt,
    controller_sha:writer.controller_sha ?? claim.workflow_sha, closed_at:permission.closed_at,
    observed_at:writer.observed_at ?? new Date().toISOString(),
  };
}

const unchanged = (before,after) => !!after?.permission &&
  isDeepStrictEqual(before.snapshot,after.snapshot) && isDeepStrictEqual(before.permission,after.permission);

async function confirmed(context,seal) {
  const sample = await inspectApprovalRelease(context,seal);
  // A seal may already have consumed the ledger write. A pending
  // integration is only meaningful before a release has begun.
  if (!sample?.permission) return sample?.state === "alert" ? sample : refused();
  if (Date.parse(seal.createdAt)>Date.now() || Date.parse(seal.entry.observed_at)<Date.parse(sample.completedAt) ||
      !isDeepStrictEqual(seal.entry,releaseEntry(sample,seal.entry)) ||
      !isDeepStrictEqual(seal,await readApprovalRelease(source(context)))) return refused();
  return {state:"cleanup-verified", merged:sample.permission.merged, database:"absent"};
}

export async function verifyReleasedPreview(input) {
  try {
    const context = dispatch(input);
    const seal = context && await readApprovalRelease(source(context));
    if (seal) return await confirmed(context,seal);
  } catch {
    return refused();
  }
  return refused();
}

export async function releasePreviewApproval(input) {
  try {
    const context = dispatch(input);
    const {approvalRetirementAccessToken:accessToken,authorizeApprovalRelease:authorize} = input;
    if (!context || typeof authorize !== "function" ||
        !separateDeploymentAccess(context, context.approvalReleaseAccessToken, accessToken)) return refused();
    const journal = source(context);
    const before = await inspectApprovalRelease(context);
    if (!before) return refused();
    if (before.state === "alert") return before;
    // Once sealed, only read-only verification can settle this release.
    if (!await unusedApprovalRelease(journal)) return refused();
    if (!before.permission) return before.state === "wait" ? before : refused();
    if (await authorize(before.permission) !== true) return refused();
    const recheck = async () => unchanged(before, await inspectApprovalRelease(context)) &&
      await authorize(before.permission) === true && unchanged(before, await inspectApprovalRelease(context)) &&
      await before.scope.stillCurrent();
    const entry = releaseEntry(before);
    if (Date.parse(entry.observed_at) < Date.parse(before.completedAt)) return refused();
    const result = await writeApprovalRelease({...journal,entry,authorize:recheck});
    if (result.state !== "created") return refused();
    const seal = await readApprovalRelease(journal);
    if (seal?.generation !== result.generation || !isDeepStrictEqual(entry,seal.entry)) return refused();
    const retired = await retirePreviewApproval({
      approval:before.scope.approval, generation:entry.approval_generation, accessToken, request:context.request,
      authorize: async () => await recheck() && isDeepStrictEqual(seal,await readApprovalRelease(journal)) &&
        await before.scope.stillCurrent(),
    });
    if (retired.state === "retired") return await confirmed(context,seal);
  } catch {
    return refused();
  }
  return refused();
}
