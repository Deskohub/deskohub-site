// A newly probed serving generation can request missing coverage. The
// protected entry point owns all readers. A plan, commit status or workflow
// title from a pull request cannot grant permission or prove completion.
import { isDeepStrictEqual } from "node:util";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { confirmedPreviewRun } from "./confirmed-preview-run.mjs";
import {
  previewRunStartSchema, unusedPreviewRunStart, writePreviewRunStart,
} from "./preview-run-start-journal.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";
import {
  previewDispatchSchema, readPreviewDispatch, unusedPreviewDispatch, writePreviewDispatch,
} from "./preview-dispatch-journal.mjs";
import { dispatchPreviewE2E } from "./preview-e2e-dispatch.mjs";

function dispatchPermission(reader, history, flows) {
  const { proof: { publication, demand }, workflowId, target } = reader;
  const { claim, approvalGeneration } = publication;
  return Object.freeze({
    repository_id: claim.repository_id, pr_number: target.pr_number, environment_id: target.environment_id,
    head_ref: demand.requested.head_ref, head_sha: target.head_sha,
    deployment_id: target.deployment_id, generation: target.generation,
    approval_generation: approvalGeneration, workflow_id: claim.workflow_id, controller_sha: claim.workflow_sha,
    run_id: claim.run_id, run_attempt: claim.run_attempt, e2e_workflow_id: workflowId,
    requested_flows: demand.requested.flows, flows, history_digest: history.historyDigest,
    publication_digest: evidenceDigest({ target: publication.target, stage: publication.stage }),
  });
}

function dispatchAuthority({ context, publication, demand }, write, permission) {
  const { workflowId, env, request, credentials, connectCoordinator } = context;
  const { dispatchToken, dispatchJournalToken, authorizeDispatch } = write;
  const tokens = [context.approvalAccessToken, context.sandboxAccessToken, context.changeAccessToken,
    context.progressAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY, dispatchToken, dispatchJournalToken];
  if (!distinctAccessTokens(tokens) || tokens.includes(credentials.VERCEL_CLIENT_SECRET) ||
      typeof authorizeDispatch !== "function" || permission.e2e_workflow_id === workflowId ||
      permission.controller_sha === permission.head_sha) return;
  const run = { workflowId, env, request, githubToken: credentials.GH_TOKEN, desired: demand.scope.desired,
    readLease: createLeaseReader(connectCoordinator) };
  return async () => await authorizeDispatch(permission) === true &&
    isDeepStrictEqual(publication.claim, await verifyBuildAuthority(run)) && demand.stillRequested();
}

async function recordPermission(journal, permission, authorize) {
  if (!await unusedPreviewDispatch(journal)) return;
  const entry = { schema: previewDispatchSchema, ...permission, observed_at: new Date().toISOString() };
  const written = await writePreviewDispatch({ ...journal, entry, authorize });
  if (written.state !== "created") return;
  const stored = await readPreviewDispatch(journal);
  if (stored?.generation === written.generation && isDeepStrictEqual(stored.entry, entry) &&
      Date.parse(stored.createdAt) <= Date.now()) return stored;
}

// The API reply and the current attempt must agree. Keep the original run
// set intact, including older main versions that no longer supply coverage.
function startedOnly(before, after, run, { entry: intent, createdAt }, target) {
  if (!after || after.started.size !== before.started.size + 1) return false;
  const { run_id } = run;
  const created = after.started.get(run_id);
  if (!created || run_id === intent.run_id || before.started.has(run_id) ||
      created < createdAt.slice(0, 19) + "Z") return false;
  for (const [id, time] of before.started) {
    if (after.started.get(id) !== time) return false;
  }
  const expected = { target, run_id, run_attempt: "1", flows: intent.flows, state: "running" };
  return isDeepStrictEqual(after.runs, [expected, ...before.runs]);
}

// Only the operation that received this new run ID can record its start.
// An ambiguous response never takes the confirmation path on a later call.
async function confirmRun(journal, requested, run, recheck) {
  const { desired, target, request, accessToken } = journal;
  const source = { desired, target, request, accessToken, runId: run.run_id };
  if (!await unusedPreviewRunStart(source)) return false;
  const intent = requested.entry;
  const entry = {
    schema: previewRunStartSchema, repository_id: intent.repository_id, pr_number: intent.pr_number,
    environment_id: intent.environment_id, head_sha: intent.head_sha, deployment_id: intent.deployment_id,
    generation: intent.generation, e2e_run_id: run.run_id, history_digest: intent.history_digest,
    intent_generation: requested.generation, intent_digest: evidenceDigest(intent),
    observed_at: new Date().toISOString(),
  };
  if (Date.parse(entry.observed_at) < Date.parse(requested.createdAt)) return false;
  const result = await writePreviewRunStart({ ...source, entry, authorize: recheck });
  if (result?.state !== "created" || !await recheck()) return false;
  const proof = await confirmedPreviewRun(source);
  return !!proof && result.generation === proof.started.generation &&
    isDeepStrictEqual(proof.started.entry, entry) && isDeepStrictEqual(proof.requested, requested);
}

export async function dispatchMissingFlows(reader, history, flows, write) {
  const { target, proof: { demand, context, publication } } = reader;
  const permission = dispatchPermission(reader, history, flows);
  const allowed = dispatchAuthority(reader.proof, write, permission);
  if (!allowed) return;
  const { request } = context;
  const journal = { desired: demand.scope.desired, target, request,
    historyDigest: history.historyDigest, accessToken: write.dispatchJournalToken };
  const current = async () => await allowed() && await reader.stillPublished() &&
    isDeepStrictEqual(history, await reader.sample());
  const stored = await recordPermission(journal, permission, async () => await current() && await allowed());
  if (!stored) return;
  const original = async () => isDeepStrictEqual(stored, await readPreviewDispatch(journal));
  const run = await dispatchPreviewE2E({
    target, headRef: permission.head_ref, origin: publication.target.expected.deploymentOrigin, flows,
    workflowId: reader.workflowId, workflowSha: permission.controller_sha, historyDigest: history.historyDigest,
    intentGeneration: stored.generation, githubToken: context.credentials.GH_TOKEN,
    dispatchToken: write.dispatchToken, request,
    authorize: async () => await original() && await current() && await original() && await allowed(),
  });
  if (!run) return;
  const recheck = async () => await original() && await reader.stillPublished() &&
    startedOnly(history, await reader.sample(), run, stored, target) &&
    await original() && await allowed();
  if (await recheck() && await confirmRun(journal, stored, run, recheck)) {
    return { state: "dispatched", run_id: run.run_id, flows };
  }
}
