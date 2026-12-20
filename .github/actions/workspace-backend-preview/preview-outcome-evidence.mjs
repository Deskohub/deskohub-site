// Shared outcome evidence for preview coverage planning, dispatch and status
// publication. All credited completed runs must be controller-confirmed runs
// of this exact publication with uninterrupted PR-specific approval continuity
// and an approved, completed dispatching controller.
import { isDeepStrictEqual } from "node:util";
import { confirmedPreviewRun, requestRunClaim, startedInTime } from "./confirmed-preview-run.mjs";
import { successfulApprovedRequest } from "./controller-evidence.mjs";
import { evidenceDigest, isUtcTimestamp } from "./inventory-evidence.mjs";
import { separateRunAccess } from "./preview-run-permission.mjs";
import { copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { previewHistoryDigest } from "./preview-run-history.mjs";
import { previewRunTargetKey } from "./preview-run-jobs.mjs";
import { publishedApprovalCovers } from "./publication-approval.mjs";
import { isGitHubIdString, shaPattern } from "./target.mjs";

// Only the original start time orders dispatches. A retry of an existing
// ID cannot move an approved start, and two indistinguishable timestamps
// cannot establish which history the controller saw.
export function matchesPriorStarts(target, started, runId, proof) {
  try {
    const copy = copyCoverageTarget(target);
    if (!copy || !(started instanceof Map) || !isGitHubIdString(runId)) return false;
    const created = started.get(runId);
    if (
      !isUtcTimestamp(created) ||
      typeof proof?.requested?.createdAt !== "string" ||
      typeof proof?.requested?.entry?.history_digest !== "string" ||
      typeof proof?.started?.entry?.observed_at !== "string" ||
      !startedInTime(proof, created)
    ) {
      return false;
    }
    const prior = [];
    for (const [id, time] of started) {
      if (!isGitHubIdString(id) || !isUtcTimestamp(time)) return false;
      if (id === runId) continue;
      if (time === created) return false;
      if (time < created) prior.push(id);
    }
    return previewHistoryDigest(previewRunTargetKey(copy), prior) === proof.requested.entry.history_digest;
  } catch {
    return false;
  }
}

// All credited outcomes must come from controller-confirmed runs of this
// publication, including flows credited before an edit to the selection.
export async function outcomeEvidence(reader, history, permission, accessToken) {
  const proof = reader?.proof;
  return priorRunEvidence({
    target: reader?.target,
    workflowId: reader?.workflowId,
    context: proof?.context,
    desired: proof?.demand?.scope?.desired,
    approval: proof?.publication?.target?.expected?.approval,
    migration: proof?.migration?.proof,
  }, history, permission, accessToken);
}

export async function priorRunEvidence(scope, history, permission, accessToken) {
  try {
    const target = copyCoverageTarget(scope.target);
    const { approval, context, desired, workflowId } = scope;
    const request = context?.request;
    const credentials = context?.credentials;
    if (
      !target ||
      !permission ||
      typeof request !== "function" ||
      !isGitHubIdString(workflowId) ||
      workflowId === context.workflowId ||
      permission.e2e_workflow_id !== workflowId ||
      !isGitHubIdString(permission.run_id) ||
      !isGitHubIdString(permission.workflow_id) ||
      typeof permission.controller_sha !== "string" ||
      !shaPattern.test(permission.controller_sha) ||
      typeof permission.head_sha !== "string" ||
      !shaPattern.test(permission.head_sha) ||
      permission.controller_sha === permission.head_sha ||
      !separateRunAccess(context, accessToken) ||
      !Array.isArray(history?.runs) ||
      !(history.started instanceof Map)
    ) {
      return undefined;
    }
    const evidence = [];
    const seen = new Set();
    for (const run of history.runs) {
      if (
        !run ||
        !isGitHubIdString(run.run_id) ||
        seen.has(run.run_id) ||
        !isDeepStrictEqual(copyCoverageTarget(run.target), target)
      ) {
        return undefined;
      }
      seen.add(run.run_id);
      if (run.state === "superseded") continue;
      if (run.state === "running") return undefined;
      if (run.state !== "passed" && run.state !== "failed") return undefined;
      if (permission.kind === "skipped-none") {
        if (run.state === "failed") return undefined;
        continue;
      }
      const confirmed = await confirmedPreviewRun({
        desired,
        target,
        request,
        accessToken,
        runId: run.run_id,
      });
      if (!confirmed || !matchesPriorStarts(target, history.started, run.run_id, confirmed)) {
        return undefined;
      }
      const { entry } = confirmed.requested;
      if (
        (scope.migration && Date.parse(entry.observed_at) < Date.parse(scope.migration.createdAt)) ||
        entry.run_id === permission.run_id ||
        entry.e2e_workflow_id !== workflowId ||
        entry.workflow_id !== permission.workflow_id ||
        entry.controller_sha !== permission.controller_sha ||
        entry.publication_digest !== permission.publication_digest ||
        entry.flows !== run.flows ||
        !(await publishedApprovalCovers(
          context,
          approval,
          entry.approval_generation,
          permission.approval_generation
        )) ||
        !(await successfulApprovedRequest({
          claim: requestRunClaim(entry),
          githubToken: credentials.GH_TOKEN,
          request,
        }))
      ) {
        return undefined;
      }
      evidence.push([confirmed, run]);
    }
    return evidenceDigest(evidence);
  } catch {
    return undefined;
  }
}
