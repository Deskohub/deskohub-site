// A reviewed dispatch authorizes one specific frontend or API withdrawal.
// Only after both, and separately proving publishers have stopped, may
// another dispatch remove a queue's grants. All three are offline only.
import { observeApprovedPreviewBranch } from "./discover-neon.mjs";
import { isDeepStrictEqual } from "node:util";
import { previewAdmissionGrants } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewApprovalRecord } from "./approval-record.mjs";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { verifyClosedAssets, verifyRolloutSources } from "./foundation-controller.mjs";
import { publishedScope } from "./completed-rollout.mjs";
import { retiringInstallation, sameRetiringRecord } from "./retiring-record.mjs";
import { liveRetiringStage, readRetiringStage } from "./retiring-stage.mjs";
import { unknown } from "./inventory-evidence.mjs";
import { readClosedPreviewPr, readOpenPreviewPr } from "./preview-pr.mjs";
import { previewDeploymentBindingReader } from "./provider-discovery.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import {
  expectedRetirement, retirementTarget,
} from "./queue-retirement-inventory.mjs";

const unverified = () => unknown("retirement-unverified");
const readOnlyScope = Symbol("readOnlyScope");

function retirementFacts(input, snapshot, matchesPr) {
  const { env, request, credentials, workflowId, connectCoordinator, approvalAccessToken,
    sandboxAccessToken, neonProjectId } = input;
  const { record, claim } = snapshot;
  const desired = resolveClosureTarget({
    record, prNumber: env.PR_NUMBER, headSha: env.HEAD_SHA, neonProjectId,
  });
  const readLease = createLeaseReader(connectCoordinator);
  if (!desired || !readLease) return;
  const approval = currentBuildApproval(record.approvals, desired);
  if (!approval) return;
  const githubToken = credentials.GH_TOKEN;
  const reader = { desired, request, accessToken: sandboxAccessToken };
  // The approval record already binds the reviewed provider proposal.
  // As for a build, check the named reviewer of this dispatch separately.
  const sameApproval = async () =>
    await matchesPr({ desired, githubToken, request }) === true &&
    isDeepStrictEqual(record, await readPreviewApprovalRecord({ request, accessToken: approvalAccessToken }));
  const sameRun = async () => isDeepStrictEqual(claim, await verifyBuildAuthority({
    env, desired, workflowId, githubToken, request, readLease,
  }));
  const scope = stillCurrent => ({
    reader, approval, stillCurrent, installation: retiringInstallation(input, record.generation),
    sources: { context: { approval, desired, stillCurrent }, workflowId, sandbox: reader },
  });
  return { desired, approval, sameApproval, sameRun, scope };
}

function retirementAuthority(input, snapshot, action, matchesPr) {
  const authorize = action === "queue" ? input.verifyPublishersStopped : input.authorizeShutdown;
  if (typeof authorize !== "function") return;
  const facts = retirementFacts(input, snapshot, matchesPr);
  if (!facts) return;
  const { desired, approval, sameApproval, sameRun } = facts;
  const stopTarget = Object.freeze({ ...(action === "queue" ? {} : { action }), environment_id: desired.environment_id,
    head_sha: desired.version.head_sha, deployment_id: approval.vercel_deployment_id });
  const stillCurrent = async () =>
    await sameApproval() && await authorize(stopTarget) === true && await sameRun();
  return { ...facts.scope(stillCurrent), stopTarget };
}

// Read-only scope for open admission review. Carries no action, stop target
// or shutdown authorizer, so it can never serve as authority to apply a change.
export function openAdmissionReadScope(input, snapshot) {
  const facts = retirementFacts(input, snapshot, readOpenPreviewPr);
  const discover = previewDeploymentBindingReader(input);
  if (!facts || !discover) return;
  const scope = facts.scope(async () => await facts.sameApproval() && await facts.sameRun());
  const verify = (expected) => verifyRolloutSources({ ...scope.sources, discover }, expected);
  return Object.freeze({ ...scope, discover, verify, [readOnlyScope]: true });
}

export function retirementScope(input, snapshot, action) {
  const authority = retirementAuthority(input, snapshot, action, readOpenPreviewPr);
  const discover = previewDeploymentBindingReader(input);
  if (!authority || !discover) return;
  const verify = (expected) => verifyRolloutSources({ ...authority.sources, discover }, expected);
  return { ...authority, action, discover, verify };
}

export const sameClosedBranch = async (context, scope, snapshot) =>
  await observeApprovedPreviewBranch({
    desired: scope.reader.desired, projectId: context.neonProjectId, branchId: scope.approval.neon_branch_id,
    accessToken: context.credentials.NEON_API_KEY, request: context.request,
  }) === snapshot.closure.database;

export function closedDrainScope(input, snapshot) {
  const { closed_at, merged } = snapshot.closure;
  const matches = async (target) => isDeepStrictEqual({ closed_at, merged }, await readClosedPreviewPr(target));
  const authority = retirementAuthority(input, snapshot, "queue", matches);
  if (!authority) return;
  const verify = (expected, matchesReceipt) => verifyClosedAssets(authority.sources, expected, matchesReceipt);
  return { ...authority, verify };
}

const unchangedAuthority = (before, after) =>
  isDeepStrictEqual(before.claim, after.claim) && isDeepStrictEqual(before.record, after.record) &&
  isDeepStrictEqual(before.build, after.build);

function retirementStep(scope, before, observe, target, stage) {
  const { action, verify } = scope;
  const { bindings, expected } = target;
  const first = stage.publishing[0];
  const input = {
    bindings: structuredClone(bindings),
    generations: Object.freeze({ ...stage.generations }),
    publishing: Object.freeze([...stage.publishing]),
    policyEtag: action === "queue" ? stage.progress[first].etag
      : stage.services.grants[previewAdmissionGrants[action].logicalId],
  };
  let closed = false;
  let checking = false;
  let authorized = false;
  return Object.freeze({
    state: "prepared", ...input, ...(scope.publication ? { updated:true } : {}),
    // At this point Alchemy holds its own lease. Its adapter checks every
    // pending row. Read only the live prerequisites and separate registry.
    async authorize() {
      if (closed || checking || authorized) {
        closed = true;
        return false;
      }
      checking = true;
      try {
        authorized = await liveRetiringStage(scope, target, stage) &&
          await verify(expected) && isDeepStrictEqual(bindings, input.bindings) &&
          (!scope.publication || await scope.stillCurrent()) && await sameRetiringRecord(scope,target,stage);
      } catch {
        authorized = false;
      } finally {
        checking = false;
      }
      if (!authorized) closed = true;
      return !closed;
    },
    async confirm(result) {
      if (closed) return unverified();
      closed = true;
      if (checking || !authorized) return unverified();
      try {
        const saved = structuredClone(result);
        const wanted = expectedRetirement(stage, saved, action);
        if (!wanted) return unverified();
        // Confirm only after the stage lease has gone. Recover the complete
        // new observation independently, including account generations.
        const after = await observe();
        if (after.state !== "planned") return after;
        if (!unchangedAuthority(before, after) ||
            !isDeepStrictEqual(wanted, await readRetiringStage(scope, target, after, wanted.admission, stage.serving)) ||
            !await verify(expected)) return unverified();
        const final = await observe();
        if (final.state !== "planned") return final;
        if (!isDeepStrictEqual(final, after) || !isDeepStrictEqual(saved, result) ||
            !isDeepStrictEqual(bindings, input.bindings) || !await scope.stillCurrent()) return unverified();
        if (action !== "queue") return { state: wanted.admission };
        return { state: "observed", enqueuers: "absent", topic: first };
      } catch {
        return unverified();
      }
    },
  });
}

export async function prepareGrantRetirement(input, before, observe, action) {
  try {
    if (!["frontend", "api", "queue"].includes(action)) return unverified();
    const scope = await publishedScope(input, retirementScope(input, before, action), before.build);
    if (!scope) return unverified();
    return await prepareScopedRetirement(scope, before, observe);
  } catch {
    return unverified();
  }
}

// The caller establishes the two distinct sources of authority. Ordinary
// shutdown reviews one serving head. A change reviews the incoming head
// while inventory and all Alchemy operations stay on the original one.
export async function prepareScopedRetirement(scope, before, observe) {
  try {
    if (!scope || scope[readOnlyScope] === true) return unverified();
    const { action } = scope;
    if (!["frontend", "api", "queue"].includes(action) || !await scope.stillCurrent()) return unverified();
    const target = await retirementTarget(scope, before.build);
    if (!target) return unverified();
    const admission = { frontend: "open", api: "frontend-withdrawn", queue: "api-closed" }[action];
    const stage = await readRetiringStage(scope, target, before, admission, action !== "queue");
    if (!stage?.publishing.length || !await scope.verify(target.expected)) return unverified();
    const current = await observe();
    if (current.state !== "planned") return current;
    if (!isDeepStrictEqual(current, before) || !await scope.stillCurrent()) return unverified();
    return retirementStep(scope, before, observe, target, stage);
  } catch {
    return unverified();
  }
}
