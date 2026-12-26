import { previewCallbackOriginFingerprint } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
// One incoming commit, one durable handoff outside the closure records.
// The serving ledger row is retained until a reviewed dispatch has proved
// a quiet stage and preserved that identity. Never retry either write.
import { isDeepStrictEqual } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { writePreviewApproval } from "./approval-record-write.mjs";
import { drainIdentity } from "./drain-controller.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { distinctAccessTokens, evidenceDigest, unknown } from "./inventory-evidence.mjs";
import { copyChange, inspectChangeStage } from "./preview-change-controller.mjs";
import {
  previewChangeSchema, successivePreviewChangeSchema, readPreviewChange, unusedPreviewChange, writePreviewChange,
} from "./preview-change-journal.mjs";

import { verifyChangedImages } from "./changed-images.mjs";
import { previewRolloutOrder, verifyChangedRevisions } from "./changed-revisions.mjs";
import { extendRolloutHistory } from "./rollout-history.mjs";
import { outgoingHead, readRolloutHistory } from "./rollout-ledger.mjs";

const unverified = () => unknown("change-handoff-unverified");
const resultFor = (proof) => proof?.state === "alert" || proof?.state === "wait" ? proof : unverified();

function dispatch(input, write) {
  const context = copyChange(input);
  if (!context || typeof context.verifyPublishersStopped !== "function") return;
  requireTrustedContext(context.env);
  const desired = canonicalDesired(context.requested?.environment);
  const { changeAccessToken, progressAccessToken } = context;
  const approvalWriterToken = write ? input.approvalWriterToken : undefined;
  const authorizeHandoff = write ? input.authorizeHandoff : undefined;
  if (!desired || (write && typeof authorizeHandoff !== "function")) return;
  const tokens = [
    context.approvalAccessToken, context.sandboxAccessToken, changeAccessToken,
    context.receiptAccessToken, context.deploymentRequestToken,
  ];
  if (progressAccessToken !== undefined) tokens.push(progressAccessToken);
  if (write) tokens.push(approvalWriterToken);
  if (!distinctAccessTokens(tokens)) return;
  const journal = { desired, request: context.request, accessToken: changeAccessToken };
  return { context, journal, approvalWriterToken, authorizeHandoff };
}

function handoffEntry({ review, target, stage, scope }, stored) {
  const { claim, change, desired, approval, record } = review;
  const { nextApproval } = change;
  // A later inspection can have a new run, main revision and ledger
  // generation. Bind the original writer, generation and observation to
  // the exact provider identities and every surviving row.
  const source = {
    approval_generation: stored?.approval_generation ?? record.generation,
    workflow_id: claim.workflow_id, run_id: stored?.run_id ?? claim.run_id, run_attempt: claim.run_attempt,
    controller_sha: stored?.controller_sha ?? claim.workflow_sha,
    observed_at: stored?.observed_at ?? new Date().toISOString(),
  };
  return {
    schema: scope.publication ? successivePreviewChangeSchema : previewChangeSchema,
    repository_id: claim.repository_id, pr_number: claim.pr_number,
    environment_id: desired.environment_id, head_sha: claim.head_sha, head_ref: nextApproval.head_ref,
    vercel_deployment_id: nextApproval.vercel_deployment_id,
    neon_project_id: nextApproval.neon_project_id, neon_branch_id: nextApproval.neon_branch_id,
    previous_head_sha: approval.head_sha, previous_deployment_id: approval.vercel_deployment_id,
    previous_image_digest: target.expected.rollout.image_digest,
    previous_callback_origin_digest: target.expected.callbackOriginDigest,
    callback_origin_digest: previewCallbackOriginFingerprint(change.nextBinding.deployment_origin),
    writer_endpoint: target.expected.writerEndpoint,
    approval_generation: source.approval_generation, build_generation: target.expected.rollout.build_generation,
    previous_digest: evidenceDigest({ source, nextApproval, previous: drainIdentity(target, stage) }),
    workflow_id: source.workflow_id, run_id: source.run_id, run_attempt: source.run_attempt,
    controller_sha: source.controller_sha, observed_at: source.observed_at,
    ...(scope.publication ? { previous_publication_digest: scope.publication.link } : {}),
  };
}

export const matchesHandoff = (entry, proof) =>
  proof?.state === "quiet" && isDeepStrictEqual(entry, handoffEntry(proof, entry));

// A push cannot reuse a historical revision tag or implicitly adopt a
// previously published incoming tag. Both live inventories must describe
// the same predecessors as the protected records on both sides of the CAS.
async function previousAssets(journal, proof, entry) {
  const { scope } = proof;
  const source = { ...journal, desired: scope.reader.desired };
  const chain = await readRolloutHistory(source, scope.approval, entry.workflow_id);
  if (!chain) return false;
  const history = extendRolloutHistory(chain.history, outgoingHead(entry), proof.review.change.nextApproval);
  if (!history || history.some(head => head.callback_origin_digest === entry.callback_origin_digest)) return false;
  const {accessToken, request} = scope.reader;
  const reader = { desired: journal.desired, accessToken, request, history };
  const [images, revisions] = await Promise.all([
    verifyChangedImages({...reader, imageDigest:null}),
    verifyChangedRevisions({...reader, roles:previewRolloutOrder, through:null}),
  ]);
  return images && revisions && isDeepStrictEqual(chain,
    await readRolloutHistory(source, scope.approval, entry.workflow_id));
}

async function verify({ context, journal }, expected) {
  const stored = await readPreviewChange(journal);
  if (!stored || Date.parse(stored.createdAt) > Date.now() ||
      (expected && !isDeepStrictEqual(expected, stored))) return unverified();
  const { entry } = stored;
  const proof = await inspectChangeStage(context, entry);
  if (!matchesHandoff(entry, proof) || !await previousAssets(journal,proof,entry)) return resultFor(proof);
  if (!isDeepStrictEqual(stored, await readPreviewChange(journal)) ||
      !await proof.scope.stillCurrent()) return unverified();
  return { state: "change-approved", environment_id: entry.environment_id, head_sha: entry.head_sha };
}

export const changeReader = (input) => dispatch(input, false);

export async function verifyPreviewChange(input) {
  try {
    const source = dispatch(input, false);
    if (source) return await verify(source);
  } catch {
    return unverified();
  }
  return unverified();
}

export async function handoffPreviewApproval(input) {
  try {
    const source = dispatch(input, true);
    if (!source) return unverified();
    const { context, journal, approvalWriterToken, authorizeHandoff } = source;
    const before = await inspectChangeStage(context);
    if (before.state !== "quiet") return resultFor(before);
    if (!await unusedPreviewChange(journal)) return unverified();
    const entry = Object.freeze(handoffEntry(before));
    if (!await previousAssets(journal,before,entry)) return unverified();
    const authorized = async () => await before.scope.stillCurrent() && await authorizeHandoff(entry) === true;
    const recheck = async () => {
      if (await authorizeHandoff(entry) !== true) return false;
      const fresh = await inspectChangeStage(context);
      return matchesHandoff(entry, fresh) && isDeepStrictEqual(before.review.record, fresh.review.record) &&
        await previousAssets(journal,fresh,entry) && await authorized();
    };
    const result = await writePreviewChange({ ...journal, entry, authorize: recheck });
    if (result.state !== "created") return unverified();
    const recorded = await readPreviewChange(journal);
    if (recorded?.generation !== result.generation || !isDeepStrictEqual(entry, recorded.entry) ||
        Date.parse(recorded.createdAt) > Date.now()) return unverified();
    const updated = await writePreviewApproval({
      approval: before.review.change.nextApproval, generation: entry.approval_generation,
      accessToken: approvalWriterToken, request: context.request,
      authorize: async () => await recheck() && isDeepStrictEqual(recorded, await readPreviewChange(journal)) &&
        await authorized(),
    });
    if (updated.state === "approved") return await verify(source, recorded);
  } catch {
    return unverified();
  }
  return unverified();
}
