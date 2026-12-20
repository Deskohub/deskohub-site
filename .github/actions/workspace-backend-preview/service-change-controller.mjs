// Take one step per protected dispatch. A partly updated service, a lost
// answer or a missing progress record cannot turn into a second PATCH.
import { isDeepStrictEqual } from "node:util";
import {
  previewRolloutOrder, previewServiceAccounts, previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { rolloutSource } from "./changed-build.mjs";
import { evidenceDigest, unknown } from "./inventory-evidence.mjs";
import { finishProgress } from "./rollout-progress.mjs";
import { liveServiceMove, readServiceMove, verifiedServiceMove } from "./service-rollout.mjs";

const unverified = () => unknown("service-change-unverified");
const settled = () => ({ state: "services-updated" });

function decision(before, role) {
  const { request, change, next, progress } = before.evidence;
  const { review } = request;
  const { claim } = review;
  const { rollout } = next.bindings;
  return Object.freeze({
    role, environment_id: review.desired.environment_id, head_sha: claim.head_sha, deployment_id: rollout.deployment_id,
    previous_head_sha: change.entry.previous_head_sha, previous_deployment_id: change.entry.previous_deployment_id,
    change_generation: change.generation, previous_generation: progress.previous.generation,
    approval_generation: review.record.generation, build_generation: rollout.build_generation,
    image_digest: rollout.image_digest, before_digest: before.digest,
    service_digest: evidenceDigest(before.services.pins[role]), run_id: claim.run_id, controller_sha: claim.workflow_sha,
  });
}

// Compare the full result with the projection of just the selected row.
// In particular a service update cannot change any invocation policy.
function changedOnly(before, after, role, result) {
  if (!after) return false;
  const id = previewServiceLogicalIds[role];
  const generation = result.generations[id];
  const expected = structuredClone(before.stage);
  if (!generation || generation === expected.generations[id]) return false;
  expected.generations[id] = generation;
  expected.services.generations[id] = generation;
  const pins = { ...before.services.pins, [role]: result.service };
  return isDeepStrictEqual(expected.generations, result.generations) &&
    isDeepStrictEqual(expected, after.stage) && isDeepStrictEqual(pins, after.services.pins);
}

async function confirm(before, role, result, allowed) {
  const { evidence } = before;
  const { change, request, next, source, progress } = evidence;
  const { review, snapshot } = request;
  const sample = () => readServiceMove(evidence, role);
  const observed = await sample();
  if (!changedOnly(before, observed, role, result)) return;
  const authority = {
    change, claim: review.claim, build: snapshot.build, image: next.bindings.rollout.image_digest,
  };
  const authorized = async () => await allowed() && changedOnly(before, await sample(), role, result) &&
    await allowed() && await request.scope.verifyStopped();
  const recorded = await finishProgress(source.progress, progress, authority, observed.digest, authorized);
  if (!recorded) return;
  const final = await verifiedServiceMove(source);
  return final?.digest === observed.digest && isDeepStrictEqual(recorded, final.evidence.progress);
}

async function move(before, { approve, apply, record, accept }) {
  const { evidence, stage, services } = before;
  const { source, progress, previous, next } = evidence;
  const role = progress.next;
  if (!previewRolloutOrder.includes(role)) return unverified();
  const permission = decision(before, role);
  const allowed = async () => await approve(permission) === true;
  if (!await allowed() || !await liveServiceMove(before) || !await allowed()) return unverified();
  // Preparing a host can outlive a lease or the incoming head. Recheck
  // before opening the Alchemy transaction, then again at the actual write.
  const bytes = await record(next.bindings, next.expected.deploymentOrigin);
  if (!bytes || await accept(bytes) !== true || !await liveServiceMove(before) ||
      !await allowed() || !await evidence.request.scope.verifyStopped() ||
      !await evidence.request.scope.stillCurrent()) return unverified();
  const authorize = async (owned) =>
    await owned() === true && await allowed() && await liveServiceMove(before) &&
    await evidence.request.scope.stillCurrent() && await allowed() &&
    await evidence.request.scope.verifyStopped() && await owned() === true;
  const result = await apply(source.context, {
    previous: previous.bindings, next: next.bindings, role, service: services.pins[role],
    runtimeUniqueId: stage.foundation.accounts[previewServiceAccounts[role].runtime].uniqueId,
    generations: stage.generations, authorize, recheck: authorize,
  });
  if (result && await confirm(before, role, result, allowed)) return { state: "service-updated", role };
  return unverified();
}

async function run(input, change) {
  const source = rolloutSource(input);
  const approve = change && input.authorizeServiceChange;
  const accept = change && input.acceptRuntimeBinding;
  if (!source || (change && (typeof approve !== "function" || typeof accept !== "function"))) return unverified();
  const before = await verifiedServiceMove(source);
  if (!before) return unverified();
  if (before.expected.through === "api" && before.evidence.progress.next === "api-access") return settled();
  return change ? move(before, { ...change, approve, accept }) : unverified();
}

export const movePreviewService = (input, change) => run(input, change).catch(unverified);
export const verifyMovedPreviewServices = (input) => run(input).catch(unverified);
