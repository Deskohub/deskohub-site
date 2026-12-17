// The published-image path for a PR whose previous deployment has been
// deliberately drained. Do not mask a build claim for ordinary plans or
// turn an in-flight build into an idle receipt for any other operation.
import { changedStageDigest } from "./completed-rollout.mjs";
import { isDeepStrictEqual } from "node:util";
import { previewFrontendGrantLogicalId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isolatedBuildInputs, prepareBuildHandoff } from "./build-inputs.mjs";
import { decimalPattern } from "./build-record.mjs";
import { transitionBuildRecord } from "./build-record-write.mjs";
import { verifyChangedImages } from "./changed-images.mjs";
import { readOutgoingServices } from "./changed-services.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { digestPattern, evidenceDigest, refuse } from "./inventory-evidence.mjs";
import { inspectChangeBuild } from "./preview-change-controller.mjs";
import { changeReader, matchesHandoff } from "./preview-change-handoff.mjs";
import { readPreviewChange } from "./preview-change-journal.mjs";
import { approvedRollout } from "./queue-retirement-inventory.mjs";
import { readRolloutHistory } from "./rollout-ledger.mjs";
import { finishProgress, matchesResult, readProgress } from "./rollout-progress.mjs";

const unverified = () => refuse("change-build-unverified");

export function rolloutSource(input) {
  const change = changeReader(input);
  if (!change) return;
  const { context, journal } = change;
  const { progressAccessToken } = context;
  // The change reader already checked the copied credentials as a set.
  if (progressAccessToken === undefined) return;
  const progress = { ...journal, accessToken: progressAccessToken };
  const sandbox = { ...journal, accessToken: context.sandboxAccessToken };
  return { context, journal, progress, sandbox };
}

export function changedBuildSource(input) {
  const source = rolloutSource(input);
  return source && { ...source, authorizeChangeBuild: input.authorizeChangeBuild };
}

const receiptFor = ({ change, proof, build, pins }) => ({
  claim: proof.review.claim,
  generation: build.generation,
  approval: proof.review.change.nextApproval,
  approvalGeneration: proof.review.record.generation,
  repositoryIdentity: proof.target.expected.repository,
  changeGeneration: change.generation,
  changeDigest: evidenceDigest(change.entry),
  serviceDigest: evidenceDigest(pins),
});

const permitted = (source, phase, sample) => {
  const { authorizeChangeBuild } = source;
  const { change, proof, build, image } = sample;
  const { claim, desired } = proof.review;
  const permission = Object.freeze({
    phase, environment_id: desired.environment_id, head_sha: claim.head_sha,
    deployment_id: change.entry.vercel_deployment_id, previous_head_sha: change.entry.previous_head_sha,
    change_generation: change.generation, approval_generation: proof.review.record.generation,
    build_generation: build.generation, run_id: claim.run_id, controller_sha: claim.workflow_sha,
    ...(image && { image_digest: image }),
  });
  return async () => await authorizeChangeBuild(permission) === true;
};

async function readStage(source, change, progress, build, image) {
  const { entry } = change;
  const proof = await inspectChangeBuild(source.context, entry, build);
  if (!matchesHandoff(entry, proof)) return;
  const { stage, review } = proof;
  const { nextApproval } = review.change;
  const history = () => readRolloutHistory(source.journal, nextApproval, review.claim.workflow_id);
  const chain = await history();
  if (!chain || !isDeepStrictEqual(chain.records.at(-1), change)) return;
  const services = () => readOutgoingServices(source.sandbox, chain.history, stage.foundation.accounts);
  const before = await services();
  if (!before) return;
  const { pins, ...old } = before;
  old.grants = { ...old.grants, [previewFrontendGrantLogicalId]: stage.foundation.accountPolicies["frontend-invoker"] };
  if ((proof.scope.publication && !isDeepStrictEqual(pins, stage.pins)) ||
      !isDeepStrictEqual(old, stage.services) ||
      !await verifyChangedImages({ ...source.sandbox, history: chain.history, imageDigest: image })) return;
  const tag = await observePreviewImage(source.sandbox);
  if (image === null ? tag.state !== "absent" : tag.state !== "present" || tag.value.digest !== image) return;
  if (!isDeepStrictEqual(before, await services()) || !isDeepStrictEqual(chain, await history()) ||
      !isDeepStrictEqual(change, await readPreviewChange(source.journal)) ||
      !isDeepStrictEqual(progress, await readProgress(source.progress, change)) ||
      !await proof.scope.stillCurrent()) return;
  return { change, proof, progress, build, image, pins };
}

async function sampleBuild(source, receipt, image, publication) {
  const change = await readPreviewChange(source.journal);
  if (!change || change.entry.workflow_id !== source.context.workflowId ||
      Date.parse(change.createdAt) > Date.now()) return;
  const progress = await readProgress(source.progress, change);
  if (!progress || (publication ? progress.completed.length !== 1 : progress.next !== "image")) return;
  const published = publication && progress.completed[0].entry;
  const generation = published ? published.build_generation : receipt ? receipt.generation : change.entry.build_generation;
  if (typeof generation !== "string" || !decimalPattern.test(generation)) return;
  const build = { generation, claim: receipt ? receipt.claim : null };
  if (receipt && (generation === change.entry.build_generation || !receipt.claim)) return;
  const expected = published ? published.image_digest : image;
  const sample = await readStage(source, change, progress, build, expected);
  if (!sample || (receipt && !isDeepStrictEqual(receipt, receiptFor(sample)))) return;
  return sample;
}

async function authorized(source, phase, receipt, image = null) {
  const sample = await sampleBuild(source, receipt, image, false);
  if (!sample) return;
  const allowed = permitted(source, phase, sample);
  const recheck = async () => {
    if (!await allowed()) return false;
    const fresh = await sampleBuild(source, receipt, image, false);
    return !!fresh && isDeepStrictEqual(receiptFor(sample), receiptFor(fresh)) && await allowed();
  };
  return { sample, recheck };
}

function transition(source, operation, gate) {
  const { request, desired, accessToken } = source.sandbox;
  const { workflowId } = source.context;
  const { claim } = gate.sample.proof.review;
  return transitionBuildRecord({
    operation, desired, accessToken, request, workflowId, claim,
    generation: gate.sample.build.generation, authorize: gate.recheck,
  });
}

export async function claimChangedBuild(source) {
  const gate = await authorized(source, "claim");
  if (!gate) return unverified();
  const result = await transition(source, "claim", gate);
  if (result.state !== "claimed") return result;
  const receipt = { ...receiptFor(gate.sample), generation: result.generation };
  return await sampleBuild(source, receipt, null, false) ? { state: "claimed", receipt } : unverified();
}

export async function changedCheckpoint(source, phase, receipt) {
  if (!receipt || !["build","publish"].includes(phase)) return unverified();
  const gate = await authorized(source, phase, receipt);
  if (!gate || !await gate.recheck()) return unverified();
  if (phase === "publish") return { state: "verified", phase };
  const output = prepareBuildHandoff(isolatedBuildInputs(source.journal.desired, receipt.generation));
  return output ? { state: "verified", phase, output } : unverified();
}


function readyToUpdate({ proof, build, change, image, pins }) {
  const { stage, review } = proof;
  const rollout = approvedRollout(review.desired, build, review.change.nextApproval, image);
  // The handoff seals the outgoing publication. The move reader rebuilds
  // the same quiet stage under the incoming rollout and its own history.
  const { publication, pins: previousPins, ...drained } = stage;
  return changedStageDigest(change, rollout, drained, pins);
}

export async function verifyChangedImage(source) {
  const sample = await sampleBuild(source, undefined, null, true);
  if (!sample) return unverified();
  const digest = readyToUpdate(sample);
  if (!matchesResult(sample.progress, digest)) return unverified();
  const fresh = await sampleBuild(source, undefined, null, true);
  if (!fresh || !isDeepStrictEqual(sample.progress, fresh.progress) ||
      !isDeepStrictEqual(receiptFor(sample), receiptFor(fresh))) return unverified();
  return { state: "image-verified", environment_id: sample.change.entry.environment_id,
    head_sha: sample.change.entry.head_sha };
}

export async function releaseChangedBuild(source, receipt, image) {
  if (!receipt || typeof image !== "string" || !digestPattern.test(image)) return unverified();
  const gate = await authorized(source, "release", receipt, image);
  if (!gate) return unverified();
  const result = await transition(source, "release", gate);
  if (result.state !== "released") return result;
  const { change, progress, proof } = gate.sample;
  const build = { generation: result.generation, claim: null };
  const observe = async () => {
    const sample = await readStage(source, change, progress, build, image);
    if (!sample || !isDeepStrictEqual(receiptFor(sample), { ...receipt, generation: build.generation })) return;
    return readyToUpdate(sample);
  };
  const digest = await observe();
  if (!digest) return unverified();
  const confirm = permitted(source, "confirm", { change, proof, build, image });
  const authority = { change, claim: proof.review.claim, build, image };
  const verified = await finishProgress(source.progress, progress, authority, digest,
    async () => await confirm() && await observe() === digest && await confirm());
  if (!verified || (await verifyChangedImage(source)).state !== "image-verified") return unverified();
  return { state: "released", generation: result.generation };
}
