// An active protected controller collects proof from completed, separately
// authorized runs. No workflow calls this adapter. Status history can block
// a write, but can never count as coverage.
import { publishedApprovalCovers } from "./publication-approval.mjs";
import { isDeepStrictEqual } from "node:util";
import { confirmedPreviewRun, requestRunClaim, startedInTime } from "./confirmed-preview-run.mjs";
import { successfulApprovedRequest } from "./controller-evidence.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { readPreviewStatusEvidence, writePreviewCommitStatus } from "./preview-commit-status.mjs";
import { previewHistoryDigest } from "./preview-run-history.mjs";
import { previewRunTargetKey } from "./preview-run-jobs.mjs";
import { matchesStatus, statusPublication } from "./preview-status-publication.mjs";
import { previewRunAuthority, previewRunPermission } from "./preview-run-permission.mjs";

function verdict(plan, requested) {
  if (plan.state === "covered") return { kind: "passed", flows: requested.flows };
  if (plan.state === "rerun-required") return { kind: "failed", flows: plan.flows };
  if (plan.state === "preview-only") return { kind: "skipped-none", flows: "none" };
}

// Only the original start time orders dispatches. A retry of an existing
// ID cannot move an approved start, and two indistinguishable timestamps
// cannot establish which history the controller saw.
function matchesPriorStarts(target, started, runId, proof) {
  const created = started.get(runId);
  if (!startedInTime(proof, created)) return false;
  const prior = [];
  for (const [id, time] of started) {
    if (id === runId) continue;
    if (time === created) return false;
    if (time < created) prior.push(id);
  }
  return previewHistoryDigest(previewRunTargetKey(target), prior) === proof.requested.entry.history_digest;
}

// All credited outcomes must come from controller-confirmed runs of this
// publication, including flows credited before an edit to the selection.
async function outcomeEvidence(reader, history, permission, accessToken) {
  const { target, proof: { context, demand } } = reader;
  const { request, credentials } = context;
  const evidence = [];
  for (const run of history.runs) {
    if (run.state === "superseded") continue;
    if (run.state === "running") return;
    if (permission.kind === "skipped-none") {
      if (run.state === "failed") return;
      continue;
    }
    const proof = await confirmedPreviewRun({ desired: demand.scope.desired, target,
      request, accessToken, runId: run.run_id });
    if (!proof || !matchesPriorStarts(target, history.started, run.run_id, proof)) return;
    const { entry } = proof.requested;
    if (entry.run_id === permission.run_id || entry.e2e_workflow_id !== reader.workflowId ||
        entry.workflow_id !== permission.workflow_id || entry.controller_sha !== permission.controller_sha ||
        entry.publication_digest !== permission.publication_digest || entry.flows !== run.flows ||
        !await publishedApprovalCovers(context, reader.proof.publication.target.expected.approval,
          entry.approval_generation, permission.approval_generation) ||
        !await successfulApprovedRequest({
          claim: requestRunClaim(entry), githubToken: credentials.GH_TOKEN, request,
        })) return;
    evidence.push([proof, run]);
  }
  return evidenceDigest(evidence);
}

export async function publishVerifiedStatus(reader, history, plan, write) {
  const { proof: { demand, context } } = reader;
  const { credentials, request } = context;
  const { statusToken, dispatchJournalToken, statusJournalToken, authorizeStatus } = write;
  const result = verdict(plan, demand.requested);
  if (!result) return;
  const selection = previewRunPermission(reader, history, result.flows);
  const scope = { desired: demand.scope.desired, githubToken: credentials.GH_TOKEN, request };
  const expected = Object.freeze({ ...selection, kind: result.kind });
  const validate = previewRunAuthority(reader.proof, expected, dispatchJournalToken, statusToken, authorizeStatus,
    statusJournalToken);
  if (!validate) return;
  const evidence = () => outcomeEvidence(reader, history, expected, dispatchJournalToken);
  const digest = await evidence();
  if (!digest) return;
  const source = await readPreviewStatusEvidence(scope);
  if (!source || (result.kind === "skipped-none" && !source.canSkip)) return;
  const { before } = source;
  const decision = Object.freeze({ ...expected, evidence_digest: digest, before_digest: source.digest });
  const allowed = () => validate(decision);
  const valid = async () => await allowed() && await reader.stillPublished() &&
    digest === await evidence() && isDeepStrictEqual(history, await reader.sample()) && await allowed();
  const ledger = await statusPublication({ desired: scope.desired, target: reader.target, request,
    accessToken: statusJournalToken }, source);
  if (!ledger) return;
  const current = async (expectedHistory) => await valid() &&
    isDeepStrictEqual(expectedHistory, await readPreviewStatusEvidence(scope)) &&
    await reader.owner() === "unique" && await allowed();
  if (matchesStatus(before, decision)) {
    if (await current(source) && await ledger.confirmed() && await allowed()) {
      return { state: "unchanged", ...result };
    }
    return;
  }
  const status = await writePreviewCommitStatus({
    ...scope, before, runId: decision.run_id, statusToken, authorize: valid, ...result,
    recheck: async () => await ledger.reserve(decision, () => current(source)) && await allowed(),
  });
  if (!status) return;
  const observed = await readPreviewStatusEvidence(scope);
  if (await ledger.confirm(status, observed, () => current(observed)) && await allowed()) {
    return { state: "published", ...result };
  }
}
