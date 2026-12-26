import { previewCallbackOriginFingerprint } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
// A push changes which PR head can authorize a dispatch. It does not
// change the identity of the services, tasks or approval still in use.
// Keep both sides pinned until the old worker has finished its work.
import { isDeepStrictEqual } from "node:util";
import { reviewedPreviewRequest } from "./approval-controller.mjs";
import { proposedApprovalRecord, readPreviewApprovalRecord } from "./approval-record.mjs";
import { buildingFromPublication, publishedScope } from "./completed-rollout.mjs";
import { deploymentSource } from "./confirmed-deployment.mjs";
import { copyClosureDispatch } from "./closure-controller.mjs";
import { observeChangeBuildQueues, observeQueueGrantSnapshot, observeSupersededPreview } from "./closure-inventory.mjs";
import { verifyOutgoingAssets, verifyRolloutSources } from "./foundation-controller.mjs";
import { distinctAccessTokens, isString, unknown } from "./inventory-evidence.mjs";
import { readPreviewChangeBinding } from "./preview-change-binding.mjs";
import { readOpenPreviewPr } from "./preview-pr.mjs";
import { prepareScopedRetirement } from "./queue-retirement-controller.mjs";
import { retirementTarget } from "./queue-retirement-inventory.mjs";
import { readRetiringStage } from "./retiring-stage.mjs";
import { unusedPreviewChange } from "./preview-change-journal.mjs";
import { extendRolloutHistory } from "./rollout-history.mjs";

const unverified = () => unknown("previous-preview-unverified");

export function copyChange(input) {
  const { readPr, authorizeChange, output, requested, deploymentRequestToken, receiptAccessToken } = input;
  const dispatch = copyClosureDispatch(input);
  const credentials = [
    dispatch?.approvalAccessToken, dispatch?.sandboxAccessToken, deploymentRequestToken, receiptAccessToken,
  ];
  if (dispatch?.changeAccessToken !== undefined) credentials.push(dispatch.changeAccessToken);
  if (dispatch?.progressAccessToken !== undefined) {
    if (dispatch.changeAccessToken === undefined) return;
    credentials.push(dispatch.progressAccessToken);
  }
  if (!distinctAccessTokens(credentials) || !isString(output)) return;
  return {
    ...dispatch, requested: structuredClone(requested), output, readPr, authorizeChange,
    deploymentRequestToken, receiptAccessToken,
  };
}

async function verifiedChange(options) {
  const review = await reviewedPreviewRequest(options);
  if (!review) return;
  const { request, approvalAccessToken } = options;
  const { context, decision } = review;
  const { claim } = context;
  const ledger = () => readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
  const record = await ledger();
  if (record?.generation !== decision.generation ||
      !proposedApprovalRecord(record.approvals, decision.approval).bytes) return;
  const approval = record.approvals.find((row) => row.pr_number === claim.pr_number);
  if (!approval) return;
  return matchChange(options, review, record, approval, ledger, false);
}

// A stored handoff can recover only the read-only proof after a ledger
// write. The ordinary shutdown path above never consults an archive.
async function transferredChange(options, entry) {
  const review = await reviewedPreviewRequest(options);
  if (!review) return;
  const { request, approvalAccessToken } = options;
  const { context, decision } = review;
  const ledger = () => readPreviewApprovalRecord({ request, accessToken: approvalAccessToken });
  const record = await ledger();
  if (!record || record.generation === entry.approval_generation ||
      entry.workflow_id !== context.claim.workflow_id) return;
  const sameRun = context.claim.run_id === entry.run_id;
  if (sameRun && (context.claim.workflow_sha !== entry.controller_sha ||
      decision.generation !== entry.approval_generation)) return;
  if (!sameRun && decision.generation !== record.generation) return;
  const installed = record.approvals.find((row) => row.pr_number === context.claim.pr_number);
  if (!isDeepStrictEqual(installed, decision.approval)) return;
  const approval = { ...installed, head_sha: entry.previous_head_sha, vercel_deployment_id: entry.previous_deployment_id };
  if (!proposedApprovalRecord(record.approvals, approval).bytes) return;
  return matchChange(options, review, record, approval, ledger, true);
}

async function matchChange(options, review, record, approval, ledger, transferred) {
  const { request, credentials, neonProjectId } = options;
  const { context, decision } = review;
  const { desired, claim } = context;
  const rediscover = () => readPreviewChangeBinding({ desired, approval, credentials, neonProjectId, request });
  const change = await rediscover();
  if (!change || !isDeepStrictEqual(change.nextApproval, decision.approval)) return;
  const sameDeployment = await deploymentSource(options, desired, decision.approval);
  if (!sameDeployment) return;
  const current = async () =>
    isDeepStrictEqual(change, await rediscover()) && await sameDeployment() &&
    await readOpenPreviewPr({ desired, githubToken: credentials.GH_TOKEN, request }) === true &&
    isDeepStrictEqual(record, await ledger()) && await context.stillCurrent();
  return { desired, claim, approval, record, change, current, transferred };
}

const permissionFor = ({ desired, change, record, claim, approval }, before, action) =>
  Object.freeze({
    action,
    environment_id: desired.environment_id, head_sha: desired.version.head_sha,
    deployment_id: change.nextApproval.vercel_deployment_id,
    previous_head_sha: approval.head_sha, previous_deployment_id: approval.vercel_deployment_id,
    approval_generation: record.generation, build_generation: before.build.generation,
    run_id: claim.run_id, controller_sha: claim.workflow_sha,
    ...(action === "queue" && before.plan.remove.length ? { topic: before.plan.remove[0].topic } : {}),
  });

// Observe at the incoming head, but sample both sides of the database
// and queue checks against the previous head's actual approval row.
function sampler(options, review, action, build) {
  const { request, credentials, approvalAccessToken, sandboxAccessToken, neonProjectId, workflowId } = options;
  const { claim, change, record, desired } = review;
  const source = {
    desired: change.previous, githubToken: credentials.GH_TOKEN, neonAccessToken: credentials.NEON_API_KEY,
    approvalAccessToken, sandboxAccessToken, neonProjectId, workflowId, request, expectedRecord: record,
  };
  return async () => {
    const sample = !review.transferred
      ? await observeSupersededPreview(source, desired, action)
      : build
        ? await observeChangeBuildQueues({ ...source, desired }, build)
        : await observeQueueGrantSnapshot({ ...source, desired });
    if (sample.state !== "planned") return sample;
    return { ...sample, claim };
  };
}

function changeAuthority(options, review, before, action, inspecting, build) {
  const { change, approval, current } = review;
  const { request, workflowId, sandboxAccessToken, authorizeChange, verifyPublishersStopped } = options;
  const desired = change.previous;
  const reader = { desired, request, accessToken: sandboxAccessToken };
  const permission = permissionFor(review, before, action);
  const verifyStopped = async () => await verifyPublishersStopped(permission) === true;
  const allowed = async () =>
    (inspecting || await authorizeChange(permission) === true) &&
    (action !== "queue" || await verifyStopped());
  // A lease, approval or live target lookup may take time. Neither
  // authorization can be cached across those reads.
  const stillCurrent = async () => await allowed() && await current() && await allowed();
  const context = { approval, desired, stillCurrent };
  const discover = async () => change.previousBinding;
  const input = { context, workflowId, sandbox: reader, discover };
  const verify = (expected) => build
    ? verifyOutgoingAssets(input, expected, build)
    : verifyRolloutSources(input, expected);
  return { reader, approval, action, discover, verify, stillCurrent, verifyStopped };
}

// A fresh push must be a possible continuation before withdrawing any
// permission. Reusing an old revision tag or deployment strands the PR.
function distinctHead({ change, approval }, publication) {
  const current = {
    head_sha: approval.head_sha, deployment_id: approval.vercel_deployment_id,
    image_digest: publication.image, database_branch_id: approval.neon_branch_id,
    writer_endpoint: publication.writer, callback_origin_digest: publication.callbackOriginDigest,
  };
  const next = previewCallbackOriginFingerprint(change.nextBinding.deployment_origin);
  const prior = extendRolloutHistory(publication.history, current, change.nextApproval);
  return !!prior && !prior.some(head => head.callback_origin_digest === next);
}

async function previousScope(options, review, before, { action, inspecting, entry, build }) {
  const scope = changeAuthority(options, review, before, action, inspecting, build);
  const { changeAccessToken: accessToken, request } = options;
  // Initial deployments have no handoff. Their independent readers require
  // generation one and created service rows, even if a reader is omitted.
  if (accessToken === undefined) return entry ? undefined : scope;
  const journal = { desired: scope.reader.desired, accessToken, request };
  if (await unusedPreviewChange(journal)) {
    if (entry?.previous_publication_digest !== undefined) return;
    return { ...scope, stillCurrent: async () => await unusedPreviewChange(journal) && await scope.stillCurrent() };
  }
  const verified = build
    ? await buildingFromPublication(options, scope, { generation: entry.build_generation, claim: null })
    : await publishedScope(options, scope, before.build);
  const publication = verified?.publication;
  if (!publication || !distinctHead(review, publication)) return;
  if (entry && (entry.previous_publication_digest !== publication.link ||
      entry.previous_image_digest !== publication.image || entry.writer_endpoint !== publication.writer ||
      entry.previous_callback_origin_digest !== publication.callbackOriginDigest ||
      Date.parse(entry.observed_at) < Date.parse(publication.createdAt))) return;
  return verified;
}

async function quietStage(scope, before, observe, serving = before.build) {
  if (before.plan.remove.length) return { state: "wait", reason: "enqueue-grants-remain" };
  const target = await retirementTarget(scope, serving);
  if (!target) return unverified();
  const read = () => readRetiringStage(scope, target, before, "api-closed", false);
  const stage = await read();
  if (!stage || stage.publishing.length || !await scope.verify(target.expected) ||
      !isDeepStrictEqual(stage, await read()) || !isDeepStrictEqual(before, await observe()) ||
      !await scope.stillCurrent()) return unverified();
  return { state: "quiet", stage, target };
}

// A movement starts from the transferred approval. It has no authority
// over the outgoing approval and cannot treat a claimed build as idle.
export async function inspectRolloutRequest(options, entry) {
  const review = await transferredChange(options, entry);
  if (!review) return;
  const observe = sampler(options, review, "queue");
  const snapshot = await observe();
  if (snapshot.state !== "planned" || snapshot.build.claim !== null) return;
  const scope = await previousScope(options, review, snapshot, { action: "queue", inspecting: true, entry, build: snapshot.build });
  if (!scope) return;
  return { review, snapshot, scope, observe };
}

async function inspectStage(options, entry, build) {
  const review = entry ? await transferredChange(options, entry) : await verifiedChange(options);
  if (!review) return unverified();
  if (build?.claim && !isDeepStrictEqual(review.claim, build.claim)) return unverified();
  const observe = sampler(options, review, "queue", build);
  const before = await observe();
  if (before.state !== "planned") return before;
  const scope = await previousScope(options, review, before, { action: "queue", inspecting: true, entry, build });
  if (!scope) return unverified();
  const serving = build ? { generation: entry.build_generation, claim: null } : before.build;
  const proof = await quietStage(scope, before, observe, serving);
  if (proof.state !== "quiet") return proof;
  return { ...proof, review, scope };
}

export const inspectChangeStage = (options, entry) => inspectStage(options, entry);
export const inspectChangeBuild = (options, entry, build) =>
  entry && build ? inspectStage(options, entry, build) : undefined;

async function inspectDrain(scope, before, observe, desired) {
  const proof = await quietStage(scope, before, observe);
  if (proof.state !== "quiet") return proof;
  return { state: "previous-drained", environment_id: desired.environment_id,
    head_sha: desired.version.head_sha, previous_head_sha: scope.approval.head_sha };
}

async function change(input, action, apply) {
  try {
    const options = copyChange(input);
    if (!options || (apply && typeof options.authorizeChange !== "function") ||
        (action === "queue" && typeof options.verifyPublishersStopped !== "function")) return unverified();
    const review = await verifiedChange(options);
    if (!review) return unverified();
    const observe = sampler(options, review, action);
    const before = await observe();
    if (before.state !== "planned") return before;
    const inspecting = !apply || (action === "queue" && !before.plan.remove.length);
    const scope = await previousScope(options, review, before, { action, inspecting });
    if (!scope) return unverified();
    if (inspecting) return await inspectDrain(scope, before, observe, review.desired);
    const step = await prepareScopedRetirement(scope, before, observe);
    if (step.state !== "prepared") return step;
    const result = await apply(options, action, step);
    const confirmed = result && await step.confirm(result);
    if (confirmed?.state === "alert") return confirmed;
    if (action === "frontend" && confirmed?.state === "frontend-withdrawn") return confirmed;
    if (action === "api" && confirmed?.state === "api-closed") return confirmed;
    if (action === "queue" && confirmed?.state === "observed" &&
        confirmed.topic === before.plan.remove[0].topic) return { state: "enqueue-revoked", topic: confirmed.topic };
    const after = await observe();
    return after.state === "alert" ? after : unverified();
  } catch {
    return unverified();
  }
}

export const inspectSupersededPreview = (input) => change(input, "queue");
export const retireForPreviewChange = (input, action, apply) =>
  ["frontend", "api", "queue"].includes(action) && typeof apply === "function"
    ? change(input, action, apply) : Promise.resolve(unverified());
