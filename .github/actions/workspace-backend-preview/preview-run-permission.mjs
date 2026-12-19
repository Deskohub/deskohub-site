// Only a fresh, probed publication can bind a protected controller's
// approval. The writer, evidence reader and journal access stay separate.
import { isDeepStrictEqual } from "node:util";
import { verifyBuildAuthority } from "./build-authority.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";

export function previewRunPermission(reader, history, flows) {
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

export function previewRunAuthority({ context, publication, demand }, selection, dispatchJournalToken, writer, approve) {
  const { workflowId, env, request, credentials, connectCoordinator } = context;
  const tokens = [context.approvalAccessToken, context.sandboxAccessToken, context.changeAccessToken,
    context.progressAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY, writer, dispatchJournalToken];
  if (!distinctAccessTokens(tokens) || tokens.includes(credentials.VERCEL_CLIENT_SECRET) ||
      typeof approve !== "function" || selection.e2e_workflow_id === workflowId ||
      selection.controller_sha === selection.head_sha) return;
  const run = { workflowId, env, request, githubToken: credentials.GH_TOKEN, desired: demand.scope.desired,
    readLease: createLeaseReader(connectCoordinator) };
  return async (permission = selection) => await approve(permission) === true &&
    isDeepStrictEqual(publication.claim, await verifyBuildAuthority(run)) && demand.stillRequested();
}
