// Only a fresh, probed publication can bind a protected controller's
// approval. The writer, evidence reader and journal access stay separate.
import { isDeepStrictEqual } from "node:util";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { publicationDigest } from "./preview-migration-handoff.mjs";
import { distinctAccessTokens } from "./inventory-evidence.mjs";

export function previewRunPermission(reader, history, flows) {
  const { proof: { publication, demand, migration }, workflowId, target } = reader;
  const { claim, approvalGeneration } = publication;
  return Object.freeze({
    repository_id: claim.repository_id, pr_number: target.pr_number, environment_id: target.environment_id,
    head_ref: demand.requested.head_ref, head_sha: target.head_sha,
    deployment_id: target.deployment_id, generation: target.generation,
    approval_generation: approvalGeneration, workflow_id: claim.workflow_id, controller_sha: claim.workflow_sha,
    run_id: claim.run_id, run_attempt: claim.run_attempt, e2e_workflow_id: workflowId,
    requested_flows: demand.requested.flows, flows, history_digest: history.historyDigest,
    publication_digest: publicationDigest(publication, migration.proof),
  });
}

// A failed authorization or lost reply never makes a stored intent
// reusable. Only this call's own confirmed generation may unlock a send.
export async function recordRunPermission(journal, permission, authorize, { schema, unused, write, read }) {
  if (!await unused(journal)) return;
  const entry = { schema, ...permission, observed_at: new Date().toISOString() };
  const written = await write({ ...journal, entry, authorize });
  if (written.state !== "created") return;
  const stored = await read(journal);
  if (stored?.generation === written.generation && isDeepStrictEqual(stored.entry, entry) &&
      Date.parse(stored.createdAt) <= Date.now()) return stored;
}

export function separateRunAccess(context, ...additional) {
  const { credentials } = context;
  if (!credentials) return false;
  const tokens = [context.approvalAccessToken, context.sandboxAccessToken, context.changeAccessToken,
    context.progressAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY, ...additional,
    ...(Object.hasOwn(context,"bindingJournalToken") ? [context.bindingJournalToken] : [])];
  return distinctAccessTokens(tokens) && !tokens.includes(credentials.VERCEL_CLIENT_SECRET);
}

// Shared freshness check for a read-only review and a separately authorized
// write. A current controller alone never grants permission to publish.
export function currentPreviewRun({ context, publication, demand, migration }, selection, dispatchJournalToken, ...access) {
  const { workflowId, env, request, credentials, connectCoordinator } = context;
  if (!separateRunAccess(context, dispatchJournalToken, ...access) ||
      selection.e2e_workflow_id === workflowId ||
      selection.controller_sha === selection.head_sha) return;
  const run = { workflowId, env, request, githubToken: credentials.GH_TOKEN, desired: demand.scope.desired,
    readLease: createLeaseReader(connectCoordinator) };
  return async () => await migration.stillCurrent() &&
    isDeepStrictEqual(publication.claim, await verifyBuildAuthority(run)) && demand.stillRequested();
}

export function previewRunAuthority(proof, selection, dispatchJournalToken, writer, approve, ...additionalWriters) {
  if (typeof approve !== "function") return;
  const active = currentPreviewRun(proof, selection, dispatchJournalToken, writer, ...additionalWriters);
  if (!active) return;
  return async (permission = selection) => await approve(permission) === true && await active();
}
