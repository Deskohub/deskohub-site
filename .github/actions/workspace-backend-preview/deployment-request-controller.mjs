// The same trusted dispatch computes the proposal and, after human review,
// reconstructs it from live state. One intent may authorize only the call
// which created it. No restart or retry adopts an earlier intent.
import { isDeepStrictEqual } from "node:util";
import { verifyBuildAuthority, verifyPreviewRun } from "./build-authority.mjs";
import { unusedClosureDrain } from "./drain-receipt.mjs";
import { deploymentMetadataToken } from "./closed-vercel.mjs";
import { recordCreatedDeployment, unusedDeployment } from "./confirmed-deployment.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { deploymentPrerequisites } from "./deployment-prerequisites.mjs";
import {
  deploymentRequestSchema, readDeploymentRequest, writeDeploymentRequest,
} from "./deployment-request-journal.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import {
  confirmRequestedDeployment, readPreviewDeploymentProject, requestPreviewDeployment,
} from "./preview-deployment-request.mjs";

function proposal(claim, requested, inventory) {
  const { record, prior } = inventory;
  const { head_ref, flows, demand } = requested;
  const decision = Object.freeze({
    action: "request-frontend", ...claim, head_ref, flows, demand,
    approval_generation: record.generation, inventory_digest: evidenceDigest({ record, prior }),
  });
  const comment = "workspace-preview-v1 sha256:" + evidenceDigest(["workspace-deployment-request/v1", decision]);
  const summary = [
    "Create a Workspace preview on Vercel for PR #" + claim.pr_number,
    "The Neon integration can create or reuse the database for this branch.",
    "Environment " + claim.environment_id, "Branch " + head_ref, "Commit " + claim.head_sha,
    "Requested by " + demand + " (" + flows + ")", "Approval record generation " + record.generation,
    ...(prior.kind === "push" ? [
      "Previous approved commit " + prior.previous, "Serving deployment " + prior.deployment,
      "Serving build generation " + prior.build,
    ] : ["No previous approval, deployment, Neon branch, build history or stage."]),
    "Workflow " + claim.workflow_id + " on main at " + claim.workflow_sha,
    "Run " + claim.run_id + " attempt " + claim.run_attempt,
    "Inventory SHA-256 " + decision.inventory_digest,
    "Approve only this frontend request with the exact line below.", comment,
  ].join("\n");
  return { decision, comment, summary };
}

function intent(decision) {
  const { repository_id, pr_number, environment_id, head_sha, head_ref, approval_generation,
    inventory_digest, workflow_id, run_id, run_attempt, workflow_sha } = decision;
  return {
    schema: deploymentRequestSchema, repository_id, pr_number, environment_id, head_sha, head_ref,
    approval_generation, inventory_digest, workflow_id, run_id, run_attempt,
    controller_sha: workflow_sha, observed_at: new Date().toISOString(),
  };
}

async function prepare(input, demand, writing) {
  const { request, env, credentials, workflowId, connectCoordinator, deploymentRequestToken, receiptAccessToken,
    approvalAccessToken, sandboxAccessToken, progressAccessToken, changeAccessToken, vercelCreateToken } = input;
  const { requested, stillRequested } = demand;
  const desired = requested.environment;
  const tokens = [approvalAccessToken, sandboxAccessToken, receiptAccessToken, deploymentRequestToken, progressAccessToken,
    changeAccessToken, credentials.GH_TOKEN, credentials.NEON_API_KEY];
  if (writing) tokens.push(vercelCreateToken);
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || !distinctAccessTokens(tokens) || tokens.includes(credentials.VERCEL_CLIENT_SECRET) ||
      !requestableRef(requested.head_ref) ||
      !stillRequested() || (writing && typeof input.authorizeDeployment !== "function")) return;
  const run = { env, desired, workflowId, githubToken: credentials.GH_TOKEN, request, readLease };
  let review;
  const checkReview = proof => {
    if (!proof?.comment || review && !isDeepStrictEqual(proof, review)) return false;
    review = proof;
    return true;
  };
  const verify = () => writing ? verifyBuildAuthority({ ...run, checkReview }) : verifyPreviewRun(run);
  const claim = await verify();
  if (!claim || claim.workflow_sha === claim.head_sha || !stillRequested()) return;
  const authorized = async () => await unusedClosureDrain({ desired, request, accessToken: receiptAccessToken }) &&
    isDeepStrictEqual(claim, await verify()) && stillRequested();
  const journal = { desired, request, accessToken: deploymentRequestToken };
  if (!await unusedDeployment(journal)) return;
  const metadataToken = await deploymentMetadataToken(credentials, request);
  if (metadataToken === credentials.VERCEL_CLIENT_SECRET || !distinctAccessTokens([...tokens, metadataToken])) return;
  const read = stored => deploymentPrerequisites(input, desired, metadataToken, authorized, stored);
  const inventory = await read();
  if (!inventory) return;
  const expected = proposal(claim, requested, inventory);
  if (writing && expected.comment !== review?.comment) return;
  const matches = async stored => {
    const fresh = await read(stored);
    return !!fresh && isDeepStrictEqual(expected, proposal(claim, requested, fresh));
  };
  return { ...expected, journal, matches, metadataToken, current: inventory.current };
}

export async function proposeDeployment(input, demand) {
  const verified = await prepare(input, demand, false);
  if (verified && await verified.matches() && await unusedDeployment(verified.journal) &&
      await verified.current()) {
    return { state: "proposed", comment: verified.comment, summary: verified.summary };
  }
}

export async function submitDeployment(input, demand) {
  const verified = await prepare(input, demand, true);
  if (!verified) return;
  const { journal, matches, current, decision, metadataToken } = verified;
  const { desired, request } = journal;
  const { authorizeDeployment, vercelCreateToken: createToken } = input;
  const allowed = async () => await authorizeDeployment(decision) === true;
  const entry = intent(decision);
  const written = await writeDeploymentRequest({
    ...journal, entry, authorize: async () => await allowed() && await matches() && await allowed(),
  });
  if (written.state !== "created") return;
  const stored = await readDeploymentRequest(journal);
  if (stored?.generation !== written.generation || !isDeepStrictEqual(stored.entry, entry) ||
      Date.parse(stored.createdAt) > Date.now()) return;
  const original = async () => isDeepStrictEqual(stored, await readDeploymentRequest(journal));
  const created = await requestPreviewDeployment({
    desired, request, createToken, metadataToken,
    authorize: async () => await allowed() && await matches(stored) && await original() &&
      await current() && await allowed(),
  });
  if (!created || created.createdAt < Date.parse(stored.createdAt) || created.createdAt > Date.now()) return;
  const verifiedReply = async () =>
    await confirmRequestedDeployment({ desired, request, metadataToken, created }) &&
    await readPreviewDeploymentProject({ desired, request, accessToken: metadataToken }) &&
    await original() && await current() && await allowed();
  if (!await verifiedReply() ||
      !await recordCreatedDeployment(journal, stored, created, verifiedReply)) return;
  return { state: "requested", deployment_id: created.id };
}
