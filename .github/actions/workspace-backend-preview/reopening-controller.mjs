// The progress chain decides which grant can return. No workflow dispatch
// or caller supplies a step, a principal, a target URL or a policy body.
import { isDeepStrictEqual } from "node:util";
import {
  previewAdmissionGrants,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { publishedIdentity } from "./completed-rollout.mjs";
import { rolloutSource } from "./changed-build.mjs";
import { unknown } from "./inventory-evidence.mjs";
import { verifyLivePublishingQueues } from "./queue-inventory.mjs";
import { publishingSequence } from "./publishing-controller.mjs";
import { liveRestoration, observedRestoration, settledRestoration } from "./reopening-inventory.mjs";
import { finishProgress } from "./rollout-progress.mjs";

const unverified = () => unknown("reopening-unverified");
const ready = () => ({ state: "updated" });

function dispatch(input, apply, probe) {
  const source = rolloutSource(input);
  const { authorizeReopening, verifyPreviousAccessExpired, sendFrontend } = input;
  if (!source || (apply && typeof authorizeReopening !== "function") ||
      typeof verifyPreviousAccessExpired !== "function" || typeof sendFrontend !== "function") return;
  return { source, apply, probe, sendFrontend, authorizeReopening, verifyPreviousAccessExpired };
}

function decision(sample, step) {
  const { request, change, next, progress } = sample.evidence;
  const { review } = request;
  const { claim } = review;
  const { rollout } = next.bindings;
  return Object.freeze({
    step, environment_id: review.desired.environment_id, head_sha: claim.head_sha, deployment_id: rollout.deployment_id,
    previous_head_sha: change.entry.previous_head_sha, previous_deployment_id: change.entry.previous_deployment_id,
    change_generation: change.generation, previous_generation: progress.previous.generation,
    approval_generation: review.record.generation, build_generation: rollout.build_generation,
    image_digest: rollout.image_digest, before_digest: sample.digest,
    run_id: claim.run_id, controller_sha: claim.workflow_sha,
  });
}

const exchange = async (sample, { probe, sendFrontend }) => {
  const { next } = sample.evidence;
  return probe(next.bindings, next.expected.deploymentOrigin, sendFrontend);
};

const expired = async ({ verifyPreviousAccessExpired }, permission) =>
  await verifyPreviousAccessExpired(permission) === true;

async function verified(before, run) {
  const permission = decision(before, "publishing");
  if (!await expired(run, permission) || !await exchange(before, run)) return unverified();
  const after = await settledRestoration(run.source);
  if (!after || after.digest !== before.digest ||
      !isDeepStrictEqual(after.evidence.progress, before.evidence.progress) ||
      !await expired(run, permission) || !await after.evidence.request.scope.stillCurrent()) return unverified();
  return ready();
}

function policyRequest(before, step, allowed) {
  const { stage } = before;
  const { scope } = before.evidence.request;
  const common = { step, bindings: before.evidence.next.bindings, generations: stage.generations };
  // Lookup of the current review and lease may span a queue change.
  // Never reuse an earlier task listing across that lookup.
  const authorized = async (owned, id, progress = stage.progress) =>
    await owned() === true && await scope.stillCurrent() &&
    await verifyLivePublishingQueues(before.evidence.source.sandbox, progress) &&
    await allowed(id) && await scope.verifyStopped() && await owned() === true;
  if (step === "publishing") {
    const { queuePolicies } = stage.foundation;
    const sequence = publishingSequence(queuePolicies, (progress) => liveRestoration(before, progress));
    const authorize = async (id, owned, progress) =>
      await sequence.beforeWrite(id, progress) && await authorized(owned, id, progress);
    return { input: { ...common, queuePolicies, authorize }, complete: sequence.complete };
  }
  const grant = step === "api-access" ? previewAdmissionGrants.api : previewAdmissionGrants.frontend;
  const policyEtag = stage.services.grants[grant.logicalId];
  const authorize = async (id, owned) =>
    id === grant.logicalId && await liveRestoration(before) && await authorized(owned, id);
  return { input: { ...common, policyEtag, authorize }, complete: (result) => !!result.policyEtag };
}

async function confirm(run, before, result, allowed, generation) {
  const { source } = run;
  const { progress, request, next, change } = before.evidence;
  const step = progress.next;
  const { review, snapshot, scope } = request;
  const observe = () => observedRestoration(before, step, result);
  const sample = await observe();
  if (!sample) return;
  if (step !== "api-access") {
    const after = await exchange(sample, run);
    if (!after || (step === "publishing" && generation !== after)) return;
  }
  const authority = {
    change, claim: review.claim, build: snapshot.build, image: next.bindings.rollout.image_digest,
    identity: publishedIdentity(next, sample.stage, sample.services.pins),
  };
  const recorded = await finishProgress(source.progress, progress, authority, sample.digest, async () =>
    (await observe())?.digest === sample.digest && await scope.stillCurrent() &&
    await verifyLivePublishingQueues(source.sandbox, sample.stage.progress) &&
    await allowed() && await scope.verifyStopped());
  if (!recorded) return;
  const final = await settledRestoration(source);
  return final?.digest === sample.digest && isDeepStrictEqual(recorded, final.evidence.progress);
}

async function restore(run, before, step) {
  const { authorizeReopening, source, apply } = run;
  const permission = decision(before, step);
  const allowed = async (logical_id) => {
    const target = logical_id ? Object.freeze({ ...permission, logical_id }) : permission;
    return await authorizeReopening(target) === true && await expired(run, target);
  };
  if (!await allowed()) return unverified();
  let generation;
  if (step === "publishing") {
    generation = await exchange(before, run);
    if (!generation || (await settledRestoration(source))?.digest !== before.digest || !await allowed()) return unverified();
  }
  const { input, complete } = policyRequest(before, step, allowed);
  const result = await apply(source.context, input);
  if (!result || !complete(result) || !await confirm(run, before, result, allowed, generation)) return unverified();
  return { state: "access-restored", step };
}

async function inspect(input, apply, probe) {
  const run = dispatch(input, apply, probe);
  if (!run) return unverified();
  const before = await settledRestoration(run.source);
  if (!before) return unverified();
  const { next } = before.evidence.progress;
  if (next === undefined) return verified(before, run);
  if (!apply || !["api-access", "frontend-access", "publishing"].includes(next)) return unverified();
  return restore(run, before, next);
}

export const restoreUpdatedAccess = (input, apply, probe) => inspect(input, apply, probe).catch(unverified);
export const verifyUpdatedAccess = (input, probe) => inspect(input, undefined, probe).catch(unverified);
