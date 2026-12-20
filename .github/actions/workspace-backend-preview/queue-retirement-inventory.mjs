// A direct enqueue grant is useful evidence of work to drain. It is not
// evidence that an entire Alchemy stack is safe to change. Rebuild that
// evidence from the original approved deployment and every settled row.
import { isDeepStrictEqual } from "node:util";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import {
  previewAccountLogicalIds, previewAdmissionGrants, previewCallbackOriginFingerprint, previewEnvironmentSecretId, previewFrontendGrantLogicalId,
  previewPublishingGrants, previewQueueEnqueuers, previewQueueLogicalIds, previewQueueTopics,
  previewServiceInvokerLogicalIds, previewServiceLogicalIds, remainingPreviewQueues,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observePreviewServices, observeRetiringServices, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { initialVersion, readInitialDatabaseVersion } from "./database-version.mjs";
import { matchesSettledStage, readDrainingFoundation, readServingFoundation, readPostDrainFoundation } from "./foundation-inventory.mjs";
import { readPreviewFrontendAccess } from "./frontend-access.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { livePostDrainStage, verifyRetirementPrerequisites } from "./initial-service-inventory.mjs";
import { hasExactKeys, hexDigestPattern, isObject } from "./inventory-evidence.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { readClosedApiGrants, readPreviewServiceGrants } from "./service-grants.mjs";
import { matchesServiceRuntimes, readPreviewServiceIdentities } from "./service-state.mjs";

// A deployment, a pooled writer and an immutable image must all still
// belong to the approved head. Do not fetch a connection or a secret.
export const retirementTarget = ({ reader, discover, approval }, build) =>
  targetFrom(reader, approval, build, discover(reader.desired));

// Do not query a departed integration for a writer. This corroborates the
// approved endpoint only after matching the digest taken while it was live.
export async function closedDrainTarget({ reader, approval }, build) {
  const { api, "tasks-worker": worker } = await observeRetiringServices(reader);
  if (api?.state !== "present" || !api.value.closed || !api.value.database_endpoint) return;
  if (worker?.state !== "present" || !worker.value.callback_origin_digest) return;
  // Both fingerprints are candidates only. The caller must match the drain
  // evidence recorded while the approved frontend and writer were live.
  return targetFrom(reader, approval, build, {
    ...approval, database_endpoint: api.value.database_endpoint,
  }, { retainedOrigin: worker.value.callback_origin_digest });
}

// This target is usable only after the caller matches a completed journal
// chain. After a service is gone there is no approved API to rediscover.
// The writer is its original fingerprint. Never read a connection string.
export const deliveryTargetFromHistory = ({ reader, approval }, build, first, hasSecret) =>
  targetFrom(reader, approval, build, {
    ...approval, database_endpoint: first.writer_endpoint,
  }, { retainedOrigin: first.callback_origin_digest, hasSecret });

export const approvedRollout = (desired, build, binding, digest) => ({
    state: "planned", action: "provision", environment_id: desired.environment_id,
    head_sha: desired.version.head_sha, build_generation: build.generation,
    deployment_id: binding.vercel_deployment_id, database_branch_id: binding.neon_branch_id,
    image_digest: digest, image: desired.resources.image_repository + "@" + digest,
  });

async function targetFrom(reader, approval, build, bindingEvidence, { retainedOrigin, hasSecret = true } = {}) {
  const { desired } = reader;
  const [binding, registry, image, created] = await Promise.all([
    bindingEvidence, observeManagedRegistry(reader), observePreviewImage(reader),
    hasSecret ? readInitialDatabaseVersion(reader) : undefined,
  ]);
  if (!binding || (hasSecret && !created) || registry.state !== "present" || image.state !== "present" ||
      binding.vercel_deployment_id !== approval.vercel_deployment_id ||
      binding.neon_project_id !== approval.neon_project_id ||
      binding.neon_branch_id !== approval.neon_branch_id) return;
  const rollout = approvedRollout(desired, build, binding, image.value.digest);
  if (retainedOrigin === undefined && typeof binding.deployment_origin !== "string") return;
  const callbackOriginDigest = retainedOrigin ?? previewCallbackOriginFingerprint(binding.deployment_origin);
  if (typeof callbackOriginDigest !== "string" || !hexDigestPattern.test(callbackOriginDigest)) return;
  const expected = { approval, rollout, repository: registry.value, callbackOriginDigest,
    writerEndpoint: binding.database_endpoint, deploymentOrigin: binding.deployment_origin };
  const database = {
    secretId: previewEnvironmentSecretId(desired.environment_id, "database"),
    endpoint: binding.database_endpoint, version: created?.version ?? initialVersion,
    neonProjectId: binding.neon_project_id, neonBranchId: binding.neon_branch_id,
  };
  return { expected, created, bindings: { approval, rollout, database, callback: { originDigest: callbackOriginDigest } } };
}

const serviceReceipt = async (reader, deploymentId, foundation, admission) => {
  const services = await observePreviewServices(reader);
  const [rows, invokers, frontend] = await Promise.all([
    readPreviewServiceIdentities({ ...reader, services }),
    admission === "api-closed" ? readClosedApiGrants(reader) : readPreviewServiceGrants(reader),
    admission === "open" ? readPreviewFrontendAccess({ ...reader, deploymentId }) : undefined,
  ]);
  if (!invokers || !matchesServiceRuntimes(rows, foundation.accounts)) return;
  const grants = { [previewFrontendGrantLogicalId]: foundation.accountPolicies["frontend-invoker"] };
  const generations = { ...invokers.generations };
  if (admission === "open") {
    if (!frontend || frontend.etag !== grants[previewFrontendGrantLogicalId]) return;
    generations[previewFrontendGrantLogicalId] = frontend.generation;
  }
  const identities = {};
  for (const role of previewServiceRoles) {
    grants[previewServiceInvokerLogicalIds[role]] = invokers.policies[role];
    const id = previewServiceLogicalIds[role];
    identities[id] = rows[role].uid;
    generations[id] = rows[role].generation;
  }
  return { grants, generations, identities };
};

export const liveRetirementStage = verifyRetirementPrerequisites;

// The protected operation fixes the expected admission state. Independently
// require its live policies AND exactly its surviving rows at both listings.
// Only the two admission transitions allow a nonempty queue.
export async function readRetirementStage(reader, target, snapshot, admission, serving) {
  const { plan } = snapshot;
  const deploymentId = admission === "open" ? target.expected.rollout.deployment_id : undefined;
  const publishing = plan.remove.map(({ topic }) => topic);
  if (serving && !isDeepStrictEqual(publishing, previewQueueTopics)) return;
  const foundation = serving
    ? await readServingFoundation(reader, target.created, deploymentId, target.recordDeployment)
    : await readDrainingFoundation(reader, target.created, deploymentId, publishing, target.recordDeployment);
  return completeStage(reader, target, snapshot, {
    foundation, admission, serving, publishing, deploymentId, remaining: previewQueueTopics, live: liveRetirementStage,
  });
}

export { livePostDrainStage };

export async function readPostDrainStage(reader, target, snapshot, topics) {
  const remaining = remainingPreviewQueues(topics);
  if (!remaining || snapshot?.state !== "planned" || !snapshot.closure || snapshot.plan.remove.length !== 0) return;
  const {marker}=snapshot;
  const foundation = await readPostDrainFoundation(reader, target.created, remaining, marker, target.recordDeployment);
  return completeStage(reader, target, snapshot, {
    foundation, admission: "api-closed", serving: false, publishing: [], remaining, marker, live: livePostDrainStage,
  });
}

export function afterQueueRemoval(before, topic) {
  const remaining = remainingPreviewQueues(Object.keys(before.progress));
  if (!remaining?.length || remaining[0] !== topic ||
      before.admission !== "api-closed" || before.serving || before.publishing.length) return;
  const after = structuredClone(before);
  const id = previewQueueLogicalIds[topic];
  delete after.generations[id];
  delete after.foundation.generations[id];
  delete after.foundation.queuePolicies[topic];
  delete after.progress[topic];
  return after;
}

// Join already observed service and foundation rows to their exact queue
// observations. A caller must still check both complete stage listings.
export function assembleStage({ plan, queues }, foundation, services, { admission, serving, publishing, remaining }) {
  const generations = { ...foundation.generations, ...services.generations };
  const progress = {};
  for (const topic of previewQueueTopics) {
    const queue = queues[topic];
    if (!remaining.includes(topic)) {
      if (queue?.state !== "absent") return;
      continue;
    }
    const etag = foundation.queuePolicies[topic];
    if (queue.state !== "present" || queue.value.policy_etag !== etag ||
        queue.value.state_generation !== generations[previewQueueLogicalIds[topic]]) return;
    progress[topic] = { etag, enqueuers: publishing.includes(topic) ? previewQueueEnqueuers[topic] : [] };
  }
  for (const grant of previewPublishingGrants) {
    const queue = plan.remove.find(({topic}) => topic === grant.topic);
    if (queue) generations[grant.logicalId] = queue.grant_generations[grant.account];
  }
  return { admission, serving, foundation, services, progress, publishing, generations };
}

async function completeStage(reader, target, { plan, queues }, {
  foundation, admission, serving, publishing, deploymentId, remaining, live, marker,
}) {
  if (!foundation) return;
  const services = await serviceReceipt(reader, deploymentId, foundation, admission);
  if (!services) return;
  const stage = assembleStage({ plan, queues }, foundation, services, { admission, serving, publishing, remaining });
  if (!stage) return;
  const exact = () => settledSurvivors(reader, stage, marker);
  if (await exact() && await live(reader, target, stage) && await exact()) return stage;
}

export function settledSurvivors(reader, {generations}, marker) {
  // Only the original marker is extra. It never forms part of the digest
  // of the surviving stage or a receipt for a new apply.
  const listed = marker ? { ...generations, [previewQueueLogicalIds[marker.topic]]: marker.generation } : generations;
  return matchesSettledStage(reader, listed, Object.keys(listed));
}

function withdrawAdmission(next, action, policyEtag) {
  const { logicalId, parents } = previewAdmissionGrants[action];
  if (policyEtag === next.services.grants[logicalId]) return;
  next.services.grants[logicalId] = policyEtag;
  delete next.generations[logicalId];
  delete next.services.generations[logicalId];
  if (action === "frontend") next.foundation.accountPolicies["frontend-invoker"] = policyEtag;
  next.admission = action === "frontend" ? "frontend-withdrawn" : "api-closed";
  return new Set(parents);
}

function withdrawPublishers(next, result) {
  const topic = next.publishing.shift();
  if (!topic || result.policyEtag === next.progress[topic].etag) return;
  next.progress[topic] = { etag: result.policyEtag, enqueuers: [] };
  next.foundation.queuePolicies[topic] = result.policyEtag;
  const changed = new Set([previewQueueLogicalIds[topic]]);
  for (const grant of previewPublishingGrants) {
    if (grant.topic !== topic) continue;
    delete next.generations[grant.logicalId];
    const id = previewAccountLogicalIds[grant.account];
    changed.add(id);
  }
  return changed;
}

// Only the selected grant rows may disappear. Each parent must have
// advanced exactly where Alchemy removed those downstream dependencies.
export function expectedRetirement(stage, result, action) {
  if (!isObject(result) || !hasExactKeys(result, ["generations", "policyEtag"]) ||
      !isObject(result.generations) || !isIamPolicyEtag(result.policyEtag)) return;
  const next = structuredClone(stage);
  const changed = action === "queue"
    ? withdrawPublishers(next, result)
    : withdrawAdmission(next, action, result.policyEtag);
  if (!changed) return;
  for (const id of changed) {
    const generation = result.generations[id];
    if (!generation || next.generations[id] === generation) return;
    next.generations[id] = generation;
    const parent = Object.hasOwn(next.foundation.generations, id) ? next.foundation : next.services;
    parent.generations[id] = generation;
  }
  for (const [role, id] of Object.entries(previewAccountLogicalIds)) {
    next.foundation.accounts[role].generation = next.generations[id];
  }
  return isDeepStrictEqual(next.generations, result.generations) ? next : undefined;
}
