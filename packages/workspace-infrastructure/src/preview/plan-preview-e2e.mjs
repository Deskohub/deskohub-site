// Plan and dispatch both start with a new probe under the controller's
// branch lease. No operation accepts an earlier plan or an event's URL.
import { isDeepStrictEqual } from "node:util";
import { planPreviewCoverage } from "../../../../.github/actions/workspace-backend-preview/preview-flow-coverage.mjs";
import { outcomeEvidence } from "../../../../.github/actions/workspace-backend-preview/preview-outcome-evidence.mjs";
import { readPreviewCoverageHistory } from "../../../../.github/actions/workspace-backend-preview/preview-run-history.mjs";
import { previewRunAuthority, previewRunPermission, separateRunAccess } from "../../../../.github/actions/workspace-backend-preview/preview-run-permission.mjs";
import { readPreviewStatusOwner } from "../../../../.github/actions/workspace-backend-preview/preview-status-owner.mjs";
import { dispatchMissingFlows } from "../../../../.github/actions/workspace-backend-preview/preview-dispatch-controller.mjs";
import { publishVerifiedStatus } from "../../../../.github/actions/workspace-backend-preview/preview-status-controller.mjs";
import {
  confirmedMigration, migrationAccess,
} from "../../../../.github/actions/workspace-backend-preview/preview-migration-handoff.mjs";
import { readProbedPreview } from "./probed-preview.mjs";

function coverageReader(proof, workflowId) {
  const { publication, context, demand, generation, stillPublished } = proof;
  const { credentials, request } = context;
  const { desired } = demand.scope;
  const { claim, target: { expected } } = publication;
  const { pr_number, environment_id, head_sha } = claim;
  const target = { pr_number, environment_id, head_sha, deployment_id:expected.rollout.deployment_id, generation };
  const git = { githubToken: credentials.GH_TOKEN, request };
  const owner = () => readPreviewStatusOwner({ desired, ...git });
  const history = () => readPreviewCoverageHistory({ target, workflowId, ...git,
    workflowSha:claim.workflow_sha, created:publication.target.created.createTime });
  const sample = async () => {
    const current = await history();
    if (current && await owner() === "unique" && demand.stillRequested()) return current;
  };
  return { proof, target, workflowId, owner, history, sample, stillPublished };
}

export async function observePreviewCoverage(input, { previewOnlyEarly = false } = {}) {
  const { e2eWorkflowId } = input;
  const proof = await readProbedPreview(input);
  if (!proof || proof.state === "skipped") return proof ? { state: "done", result: proof } : undefined;
  const { requested } = proof.demand;
  if (!requested.run_e2e && previewOnlyEarly) return { state: "done", result: { state: "preview-only" } };
  const reader = coverageReader(proof, e2eWorkflowId);
  const owner = await reader.owner();
  if (!proof.demand.stillRequested()) return;
  if (owner === "shared") return { state: "done", result: { state: "blocked", reason: "shared-head" } };
  if (owner !== "unique") return;
  const history = await reader.history();
  if (!history || !await reader.stillPublished() ||
      !isDeepStrictEqual(history, await reader.sample()) || !await reader.stillPublished()) return;
  const plan = planPreviewCoverage({ target: reader.target, flows: requested.flows, runs: history.runs });
  if (plan.state === "unknown") return;
  if (plan.state === "wait") return { state: "done", result: plan };
  return { state: "ready", proof, reader, history, plan };
}

export async function verifyOutcomeEvidence(reader, history, permission, accessToken) {
  const evidence = () => outcomeEvidence(reader, history, permission, accessToken);
  const digest = await evidence();
  if (!digest) return false;
  if (history.runs.some((run) => run.state !== "superseded")) {
    if (!await reader.stillPublished() ||
        !isDeepStrictEqual(history, await reader.sample()) ||
        !await reader.stillPublished() ||
        digest !== await evidence() ||
        !isDeepStrictEqual(history, await reader.sample()) ||
        !await reader.stillPublished()) return false;
  }
  return true;
}

async function verifyCoverageOutcome(reader, history, plan, accessToken, write, status) {
  const permission = previewRunPermission(reader, history, plan.flows ?? reader.proof.demand.requested.flows);
  if (write && !previewRunAuthority(reader.proof, permission,
      write.dispatchJournalToken, write.dispatchToken, write.authorizeDispatch)) return false;
  if (status && !previewRunAuthority(reader.proof, permission,
      status.dispatchJournalToken, status.statusToken, status.authorizeStatus, status.statusJournalToken)) return false;
  return verifyOutcomeEvidence(reader, history, permission, accessToken);
}

async function coverage(input, write, status) {
  try {
    const access = migrationAccess(input);
    const journalToken = write ? write.dispatchJournalToken : status ? status.dispatchJournalToken : input.dispatchJournalToken;
    const observed = await observePreviewCoverage(input, { previewOnlyEarly: !status });
    if (!observed) return;
    if (observed.state === "done") return observed.result;
    const { proof, reader, history, plan } = observed;
    const verdict = status && ["covered", "rerun-required", "preview-only"].includes(plan.state);
    const dispatch = write && plan.state === "missing";
    const { demand, context, publication, generation } = proof;
    // Before the first dispatch, planning an uncovered selection needs no
    // database access. A completed outcome must prove its migration.
    if (!status && !write && !history.runs.some(run => run.state !== "superseded")) {
      return separateRunAccess(context, journalToken) ? plan : undefined;
    }
    const otherTokens = status ? [journalToken, status.statusToken, status.statusJournalToken]
      : write ? [journalToken, write.dispatchToken] : [journalToken];
    const migration = await confirmedMigration({
      access, context, desired: demand.scope.desired, publication, generation, otherTokens,
    });
    if (!migration || !await reader.stillPublished()) return;
    const checked = { ...reader, proof: { ...proof, migration } };
    if (verdict) return await publishVerifiedStatus(checked, history, plan, status);
    if (dispatch) return await dispatchMissingFlows(checked, history, plan.flows, write);
    if (await verifyCoverageOutcome(checked, history, plan, journalToken, write, status) &&
        await migration.stillCurrent() && await reader.stillPublished()) return plan;
  } catch {
    return undefined;
  }
}

export async function planRequestedPreviewE2E(input) {
  return await coverage(input) ?? { state:"unknown", reason:"coverage-unverified" };
}

export async function dispatchRequestedPreviewE2E(input) {
  try {
    const { dispatchToken, dispatchJournalToken, authorizeDispatch } = input;
    const result = await coverage(input, { dispatchToken, dispatchJournalToken, authorizeDispatch });
    if (result) return result;
  } catch {
    // All uncertain results require inspection of the original intent.
  }
  return { state:"unknown", reason:"dispatch-unverified" };
}

// Protected controller only. Never infer a pass from the commit status,
// the event payload or a matching GitHub run title.
export async function publishPreviewE2EStatus(input) {
  try {
    const { statusToken, dispatchJournalToken, statusJournalToken, authorizeStatus } = input;
    const result = await coverage(input, undefined, { statusToken, dispatchJournalToken, statusJournalToken, authorizeStatus });
    if (result) return result;
  } catch {
    // All uncertain results require a fresh inspection.
  }
  return { state: "unknown", reason: "status-unverified" };
}
