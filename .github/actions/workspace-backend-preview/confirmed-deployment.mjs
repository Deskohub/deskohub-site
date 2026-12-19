// The integration may become ready long after the dispatch ends. Only the
// dispatch that observed the provider's reply can name the resulting ID.
// An empty pair permits discovery of an existing integration deployment.
import { isDeepStrictEqual } from "node:util";
import {
  deploymentConfirmationSchema, readDeploymentConfirmation, unusedDeploymentConfirmation,
  writeDeploymentConfirmation,
} from "./deployment-confirmation-journal.mjs";
import { readDeploymentRequest, unusedDeploymentRequest } from "./deployment-request-journal.mjs";
import { unusedClosureDrain } from "./drain-receipt.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";

export async function confirmedDeployment(journal, workflowId) {
  const confirmed = await readDeploymentConfirmation(journal);
  if (!confirmed || Date.parse(confirmed.createdAt) > Date.now()) return;
  const { entry } = confirmed;
  const requested = await readDeploymentRequest(journal);
  if (!requested || requested.entry.workflow_id !== String(workflowId) ||
      requested.entry.controller_sha === entry.head_sha ||
      requested.generation !== entry.intent_generation ||
      evidenceDigest(requested.entry) !== entry.intent_digest ||
      Date.parse(requested.createdAt) > Date.parse(entry.deployment_created_at)) return;
  if (isDeepStrictEqual(confirmed, await readDeploymentConfirmation(journal))) return { requested, confirmed };
}

export const unusedDeployment = async journal =>
  await unusedDeploymentRequest(journal) && await unusedDeploymentConfirmation(journal);

export async function recordCreatedDeployment(journal, requested, created, current) {
  const { repository_id, pr_number, environment_id, head_sha, head_ref, workflow_id } = requested.entry;
  const entry = {
    schema: deploymentConfirmationSchema, repository_id, pr_number, environment_id, head_sha, head_ref,
    intent_generation: requested.generation, intent_digest: evidenceDigest(requested.entry),
    deployment_id: created.id, deployment_created_at: new Date(created.createdAt).toISOString(),
    observed_at: new Date().toISOString(),
  };
  const upload = await writeDeploymentConfirmation({ ...journal, entry, authorize: current });
  if (upload.state !== "created") return false;
  const pair = await confirmedDeployment(journal, workflow_id);
  return pair?.confirmed.generation === upload.generation &&
    isDeepStrictEqual(pair.confirmed.entry, entry) && isDeepStrictEqual(pair.requested, requested) && await current();
}

// A previously provisioned integration can predate our controller. Require
// positive evidence that neither record ever existed before accepting it.
// Otherwise pin both records and the exact returned ID across provider reads.
export async function deploymentSource(options, desired, approval) {
  const { deploymentRequestToken: accessToken, receiptAccessToken, request, workflowId, credentials } = options;
  const journal = { desired, request, accessToken };
  const occupied = [credentials.VERCEL_CLIENT_SECRET, options.approvalAccessToken, options.approvalWriterToken,
    options.sandboxAccessToken, options.changeAccessToken, options.progressAccessToken];
  if (!distinctAccessTokens([accessToken, receiptAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY]) ||
      occupied.includes(accessToken) || occupied.includes(receiptAccessToken)) return;
  // Closure consumes this environment across every commit, even if the PR
  // is reopened or only one of its two drain records made it to storage.
  const open = () => unusedClosureDrain({ desired, request, accessToken: receiptAccessToken });
  if (!await open()) return;
  if (await unusedDeployment(journal)) return async () => await unusedDeployment(journal) && await open();
  const proof = await confirmedDeployment(journal, workflowId);
  if (!proof || proof.confirmed.entry.deployment_id !== approval.vercel_deployment_id) return;
  return async () => isDeepStrictEqual(proof, await confirmedDeployment(journal, workflowId)) && await open();
}
