// The updated stage must still serve only its current generation after
// every grant. First-deployment readers continue to require generation 1.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewAdmissionGrants, previewFrontendGrantLogicalId, previewPublishingDependents,
  previewPublishingLogicalIds, previewQueueEnqueuers, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { changedStageDigest, publishedIdentity } from "./completed-rollout.mjs";
import { matchesNewDependents } from "./foundation-inventory.mjs";
import { liveUpdatedStage, readUpdatedStage } from "./updated-stage.mjs";
import { matchesResult } from "./rollout-progress.mjs";
import { liveRollout, readServiceMove, rolloutEvidence } from "./service-rollout.mjs";

export const liveRestoration = async (before, progress) => {
  const { evidence } = before;
  return await liveUpdatedStage(evidence.source.sandbox, evidence.next, before, progress) && await liveRollout(evidence);
};

async function observedStage(evidence, step) {
  if (step === "api") return readServiceMove(evidence, step);
  const { source, chain, request, next, change } = evidence;
  const grants = request.snapshot.plan.remove;
  if (step === "publishing") {
    if (!isDeepStrictEqual(grants.map(({topic}) => topic), previewQueueTopics)) return;
  } else if (grants.length || (step !== "api-access" && step !== "frontend-access")) return;
  const admission = step === "api-access" ? "frontend-withdrawn" : "open";
  const sample = await readUpdatedStage(source.sandbox, next, request.snapshot, chain.history, admission);
  if (!sample || !await liveRollout(evidence) || !isDeepStrictEqual(request.snapshot, await request.observe())) return;
  const digest = changedStageDigest(change, next.bindings.rollout, sample.stage, sample.services.pins, step);
  return { ...sample, evidence, digest };
}

export async function settledRestoration(source) {
  const evidence = await rolloutEvidence(source);
  if (!evidence) return;
  const { progress } = evidence;
  const sample = await observedStage(evidence, progress.completed.at(-1).entry.step);
  if (!sample || !matchesResult(progress, sample.digest)) return;
  const entry = progress.completed.at(-1).entry;
  if (entry.step === "publishing" && publishedIdentity(evidence.next, sample.stage, sample.services.pins) !== entry.identity_digest) return;
  return sample;
}

function restoreGrant(stage, step, result) {
  const api = step === "api-access";
  const { logicalId, parents } = api ? previewAdmissionGrants.api : previewAdmissionGrants.frontend;
  if (!result.policyEtag || result.policyEtag === stage.services.grants[logicalId]) return;
  stage.admission = api ? "frontend-withdrawn" : "open";
  stage.services.grants[logicalId] = result.policyEtag;
  if (!api) stage.foundation.accountPolicies["frontend-invoker"] = result.policyEtag;
  stage.services.generations[logicalId] = result.generations[logicalId];
  return { parents, added: [logicalId] };
}

function restorePublishing(stage, result) {
  if (!result.queuePolicies) return;
  stage.publishing = [...previewQueueTopics];
  for (const topic of previewQueueTopics) {
    const etag = result.queuePolicies[topic];
    if (!etag || etag === stage.foundation.queuePolicies[topic]) return;
    stage.progress[topic] = { etag, enqueuers: previewQueueEnqueuers[topic] };
    stage.foundation.queuePolicies[topic] = etag;
  }
  const parents = Object.keys(previewPublishingDependents).filter(id => previewPublishingDependents[id].length);
  return { parents, added: previewPublishingLogicalIds };
}

// Only the new members and the parent rows gaining those edges may move.
// A matching provider response alone is insufficient to establish this.
function projected(before, step, result) {
  const stage = structuredClone(before);
  const changed = step === "publishing" ? restorePublishing(stage, result) : restoreGrant(stage, step, result);
  if (!changed) return;
  const { parents, added } = changed;
  const dependents = Object.fromEntries(Object.keys(before.generations).map(id => [id, parents.includes(id) ? added : []]));
  if (!matchesNewDependents(before.generations, result.generations, dependents)) return;
  for (const id of [...parents, ...added]) {
    const generation = result.generations[id];
    stage.generations[id] = generation;
    for (const part of [stage.foundation, stage.services]) {
      if (Object.hasOwn(part.generations, id)) part.generations[id] = generation;
    }
  }
  for (const [role, id] of Object.entries(previewAccountLogicalIds)) {
    stage.foundation.accounts[role].generation = stage.generations[id];
  }
  if (isDeepStrictEqual(stage.generations, result.generations)) return stage;
}

export async function observedRestoration(before, step, result) {
  const wanted = projected(before.stage, step, result);
  if (!wanted) return;
  const first = before.evidence;
  const fresh = await rolloutEvidence(first.source);
  if (!fresh || !isDeepStrictEqual(fresh.progress, first.progress) || !isDeepStrictEqual(fresh.chain, first.chain) ||
      !isDeepStrictEqual(fresh.request.review.claim, first.request.review.claim) ||
      !isDeepStrictEqual(fresh.request.snapshot.record, first.request.snapshot.record) ||
      !isDeepStrictEqual(fresh.next, first.next)) return;
  const sample = await observedStage(fresh, step);
  if (sample && isDeepStrictEqual(sample.stage, wanted) &&
      isDeepStrictEqual(sample.services.pins, before.services.pins)) return sample;
}
