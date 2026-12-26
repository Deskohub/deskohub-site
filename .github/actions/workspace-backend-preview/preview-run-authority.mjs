import { confirmedMigration, migrationAccess, publicationDigest } from "./preview-migration-handoff.mjs";
// Inputs locate a possible request. Only the original dispatch, a human-
// approved controller and the live published deployment can establish it.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { describePreviewRequest, revalidatePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";
import { previewRunEvent, verifyActivePreviewRun } from "./active-preview-run.mjs";
import { ownsPreviewLease, successfulApprovedRequest } from "./controller-evidence.mjs";
import { confirmedPreviewRun, requestRunClaim, startedInTime } from "./confirmed-preview-run.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { distinctAccessTokens } from "./inventory-evidence.mjs";
import { planPreviewCoverage } from "./preview-flow-coverage.mjs";
import { priorRunEvidence } from "./preview-outcome-evidence.mjs";
import { previewHistoryDigest, readPreviewCoverageHistory } from "./preview-run-history.mjs";
import { previewJobProof } from "./preview-run-jobs.mjs";
import { readPreviewStatusOwner } from "./preview-status-owner.mjs";
import { bindingReaders, publicationTokens } from "./publication-readers.mjs";
import { inspectRunPublication } from "./published-preview.mjs";
import { isGitHubIdString, repositoryId } from "./target.mjs";

function runScope(input) {
  const access = migrationAccess(input);
  if (!access) return;
  const event = previewRunEvent(input.env, input.inputs);
  if (!event) return;
  const { env, inputs } = event;
  const { credentials, request, workflowId, e2eWorkflowId, dispatchJournalToken, readPr, connectCoordinator,
    approvalAccessToken, changeAccessToken, progressAccessToken, sandboxAccessToken, neonProjectId } = input;
  const providers = structuredClone(credentials);
  const git = { githubToken: providers.GH_TOKEN, request };
  const readLease = createLeaseReader(connectCoordinator);
  const readers = { credentials: providers, approvalAccessToken, sandboxAccessToken, changeAccessToken,
    progressAccessToken, request, neonProjectId, workflowId, ...bindingReaders(input) };
  const tokens = [dispatchJournalToken, ...publicationTokens(readers), git.githubToken, providers.NEON_API_KEY,
    access.receiptAccessToken,access.reader.accessToken];
  if (!readLease || typeof readPr !== "function" || !isGitHubIdString(workflowId) || workflowId === e2eWorkflowId ||
      !distinctAccessTokens(tokens) || tokens.includes(providers.VERCEL_CLIENT_SECRET)) return;
  const desired = desiredPreviewEnvironment({ repository_id: repositoryId,
    pr_number: inputs.preview_pr, head_sha: inputs.sha, head_ref: inputs.ref });
  const target = { pr_number: inputs.preview_pr, head_sha: inputs.sha, environment_id: desired.environment_id,
    deployment_id: inputs.preview_deployment, generation: inputs.preview_generation };
  const runId = env.GITHUB_RUN_ID;
  const attempt = env.GITHUB_RUN_ATTEMPT;
  const journal = { desired, target, request, runId, accessToken: dispatchJournalToken };
  const active = () => verifyActivePreviewRun({
    env, inputs, target, headRef: inputs.ref, origin: inputs.url, flows: inputs.flows,
    workflowId: e2eWorkflowId, workflowSha: env.GITHUB_WORKFLOW_SHA, historyDigest: inputs.preview_history,
    intentGeneration: inputs.preview_intent, runId, attempt, ...git,
  });
  const lease = async () => {
    const branch = desired.branch.lease_branch;
    return ownsPreviewLease(await readLease(branch), { run_id: runId, run_attempt: attempt }, branch);
  };
  return { access, readers, active, git, journal, lease, readPr, env, inputs, e2eWorkflowId };
}

function requestClaim(scope, requested) {
  const { readers, env, inputs, e2eWorkflowId } = scope;
  const { entry } = requested;
  if (entry.controller_sha === entry.head_sha || entry.workflow_id !== readers.workflowId ||
      entry.controller_sha !== env.GITHUB_WORKFLOW_SHA ||
      entry.e2e_workflow_id !== e2eWorkflowId || entry.flows !== inputs.flows ||
      entry.history_digest !== inputs.preview_history || requested.generation !== inputs.preview_intent) return;
  return requestRunClaim(entry);
}

function selected({ env, readPr }, entry) {
  const live = revalidatePreviewRequest(env, entry,
    context => describePreviewRequest(readPr(context.PR_NUMBER), context));
  return live.ok && live.request.run_e2e && live.request.flows === entry.requested_flows &&
    live.request.head_sha === entry.head_sha && live.request.head_ref === entry.head_ref;
}

async function stillEligible(scope, confirmation, claim) {
  const { journal, active, git, lease } = scope;
  const { entry } = confirmation.requested;
  return selected(scope, entry) && await active() && await lease() &&
    await successfulApprovedRequest({ claim, ...git }) &&
    await readPreviewStatusOwner({ desired: journal.desired, ...git }) === "unique" &&
    isDeepStrictEqual(confirmation, await confirmedPreviewRun(journal)) &&
    selected(scope, entry) && await lease() && await active();
}

// Remove only this active run. The same earlier run set must still justify
// exactly the missing selection that the approved controller sent.
async function currentCoverage(scope, publication, confirmation, migration) {
  const { entry } = confirmation.requested;
  const { inputs, journal: { target, runId }, env } = scope;
  const history = await readPreviewCoverageHistory({ target, workflowId: scope.e2eWorkflowId, ...scope.git,
    workflowSha: entry.controller_sha, created: publication.target.created.createTime });
  const created = history?.started.get(runId);
  if (!startedInTime(confirmation, created)) return;
  const ids = [...history.started.keys()].filter(id => id !== runId);
  if (previewHistoryDigest(inputs.preview_target, ids) !== entry.history_digest) return;
  const current = history.runs.find(run => run.run_id === runId);
  if (current?.state !== "running" || current.run_attempt !== env.GITHUB_RUN_ATTEMPT ||
      current.flows !== entry.flows) return;
  const earlier = history.runs.filter(run => run !== current);
  const plan = planPreviewCoverage({ target, flows: entry.requested_flows, runs: earlier });
  if (plan.state !== "missing" || plan.flows !== entry.flows) return;
  const earlierEvidence = await priorRunEvidence({
    context: scope.readers, target, workflowId: scope.e2eWorkflowId, migration,
    desired: scope.journal.desired, approval: publication.target.expected.approval,
  }, { started: history.started, runs: earlier },
  { ...entry, approval_generation: publication.approvalGeneration }, scope.journal.accessToken);
  if (earlierEvidence) return { history, earlierEvidence };
}

export async function readPreviewRun(input, verifyRecord) {
  const scope = runScope(input);
  if (!scope || !await scope.active() || !await scope.lease()) return;
  const { journal, readers, inputs, env } = scope;
  const confirmed = await confirmedPreviewRun(journal);
  if (!confirmed) return;
  const claim = requestClaim(scope, confirmed.requested);
  if (!claim) return;
  const eligible = () => stillEligible(scope, confirmed, claim);
  const { entry } = confirmed.requested;
  const inspect = async () => {
    if (!await eligible()) return;
    const publication = await inspectRunPublication(readers, journal.desired, entry.approval_generation, eligible, verifyRecord);
    if (!publication || publication.target.expected.deploymentOrigin !== inputs.url) return;
    const migration = await confirmedMigration({
      access: scope.access, context: readers, desired: journal.desired, publication: { ...publication, claim },
      generation: entry.generation, otherTokens: [journal.accessToken],
    });
    if (!migration || Date.parse(migration.proof.createdAt) > Date.parse(entry.observed_at) ||
        publicationDigest(publication, migration.proof) !== entry.publication_digest) return;
    const coverage = await currentCoverage(scope, publication, confirmed, migration.proof);
    if (coverage && await eligible() && await migration.stillCurrent() && await scope.lease()) {
      return { publication, coverage, migration: migration.proof };
    }
  };
  const before = await inspect();
  if (!before) return;
  const proof = previewJobProof(inputs.preview_target, entry.flows, {
    workflow_id: Number(scope.e2eWorkflowId), head_sha: entry.controller_sha,
    id: Number(journal.runId), run_attempt: Number(env.GITHUB_RUN_ATTEMPT),
  });
  return { target: before.publication.target, proof, generation: entry.generation, flows: entry.flows,
    stillCurrent: async () => isDeepStrictEqual(before, await inspect()) };
}
