// Read-only rollout plan for one PR's Workspace preview backend.
//
// `planPreviewRollout` runs the environment planner once and turns a verified
// `provision` or `reuse` outcome into the exact changes a protected rollout may
// make. Everything it returns comes from the planner's result and from the one
// inventory observation the planner judged, never from the request. It reads
// nothing else and writes nothing. Every other outcome is a refusal.
import { isDeepStrictEqual } from "node:util";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { databaseEndpointPattern, digestPattern, isObject, refuse, secretVersionPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

const unverified = Object.freeze(refuse("plan-unverified"));
const queuePrefix = "queue:";

const presentValue = (entry) =>
  isObject(entry) && entry.state === "present" && isObject(entry.value) ? entry.value : undefined;

/**
 * Wraps the inventory so the planner's single observation, and the desired
 * environment it was asked about, are kept as private copies.
 */
const capturingInventory = (inventory) => {
  const capture = { calls: 0, desired: undefined, observed: undefined };
  const observe = async (desired) => {
    capture.calls += 1;
    capture.desired = structuredClone(desired);
    const observed = structuredClone(await inventory.observe(structuredClone(desired)));
    capture.observed = observed;
    // The planner gets its own copy; ours stays what it judged.
    return structuredClone(observed);
  };
  return { capture, inventory: typeof inventory?.observe === "function" ? { observe } : inventory };
};

/** The stale services and missing queues, in the environment's own order. */
const rolloutChanges = (stale, desired, observed) => {
  const services = Object.keys(desired.resources.services);
  const topics = Object.keys(desired.resources.queues);
  const staleServices = new Map();
  const missingQueues = new Set();
  if (!Array.isArray(stale)) return undefined;
  for (const entry of stale) {
    if (!isObject(entry) || typeof entry.component !== "string") return undefined;
    const { component, reason } = entry;
    if (services.includes(component) && !staleServices.has(component)) {
      const observedService = observed.services?.[component];
      const change = reason === "absent" ? "create" : "update";
      const expectedState = change === "create" ? "absent" : "present";
      if (!isObject(observedService) || observedService.state !== expectedState) return undefined;
      staleServices.set(component, change);
      continue;
    }
    const topic = component.startsWith(queuePrefix) ? component.slice(queuePrefix.length) : undefined;
    if (topic && topics.includes(topic) && reason === "absent" && !missingQueues.has(topic) &&
        observed.queues?.[topic]?.state === "absent") {
      missingQueues.add(topic);
      continue;
    }
    return undefined;
  }
  return {
    services: services
      .filter((role) => staleServices.has(role))
      .map((role) => ({ role, name: desired.resources.services[role], change: staleServices.get(role) })),
    queues: topics
      .filter((topic) => missingQueues.has(topic))
      .map((topic) => ({ topic, name: desired.resources.queues[topic], change: "create" })),
  };
};

const verifiedRollout = (plan, desired, observed) => {
  const frontend = presentValue(observed.frontend);
  const database = presentValue(observed.database);
  const builds = presentValue(observed.builds);
  if (!frontend || !database || !builds ||
      plan.environment_id !== desired.environment_id ||
      plan.head_sha !== desired.version.head_sha ||
      plan.deployment_id !== frontend.deployment_id ||
      plan.database_branch_id !== database.branch_id) {
    return unverified;
  }

  let action;
  let changes;
  if (plan.action === "reuse") {
    action = "reuse";
    changes = { services: [], queues: [] };
    if (plan.image_digest !== presentValue(observed.image)?.digest) return unverified;
  } else {
    if (plan.build_image === true) return refuse("image-required");
    if (plan.build_image !== false || plan.build_generation !== builds.generation ||
        !isDeepStrictEqual(plan.desired, desired)) {
      return unverified;
    }
    action = "provision";
    changes = rolloutChanges(plan.stale, desired, observed);
    if (!changes || changes.services.length + changes.queues.length === 0) return unverified;
  }

  const imageDigest = presentValue(observed.image)?.digest;
  if (typeof imageDigest !== "string" || !digestPattern.test(imageDigest)) return unverified;
  return {
    state: "planned",
    action,
    environment_id: desired.environment_id,
    head_sha: desired.version.head_sha,
    build_generation: builds.generation,
    deployment_id: frontend.deployment_id,
    database_branch_id: database.branch_id,
    image_digest: imageDigest,
    image: `${desired.resources.image_repository}@${imageDigest}`,
    services: changes.services,
    queues: changes.queues,
  };
};

// Only reuse and inspection of a complete prior head need an agreed pin.
// Generic provision plans can describe partial rollouts with mixed versions.
export const servingDatabase = (desired, observed) => {
  let pin;
  for (const role of Object.keys(desired.resources.services)) {
    const service = presentValue(observed.services[role]);
    const version = service?.database_version;
    const endpoint = service?.database_endpoint;
    if (typeof version !== "string" || !secretVersionPattern.test(version) ||
        typeof endpoint !== "string" || !databaseEndpointPattern.test(endpoint) ||
        (pin && (pin.version !== version || pin.endpoint !== endpoint))) return undefined;
    pin = { version, endpoint };
  }
  return pin;
};

// Both the first image review and the rollout use the exact inventory the
// planner judged. Only the latter needs a published image.
export async function observeEnvironmentPlan(input = {}) {
  try {
    const { requested, live, inventory } = input;
    const captured = capturingInventory(inventory);
    const plan = await planPreviewEnvironment({
      requested: structuredClone(requested),
      live: structuredClone(live),
      inventory: captured.inventory,
    });
    if (!isObject(plan)) return unverified;
    if (plan.action !== "provision" && plan.action !== "reuse") {
      return typeof plan.reason === "string" && plan.reason.length > 0 ? refuse(plan.reason) : unverified;
    }
    const { calls, desired, observed } = captured.capture;
    if (calls !== 1 || !isObject(observed) || !desired || !canonicalDesired(desired)) return unverified;
    return { state: "observed", plan, desired, observed };
  } catch {
    return unverified;
  }
}

export async function observePreviewRollout(input = {}) {
  try {
    const evidence = await observeEnvironmentPlan(input);
    if (evidence.state !== "observed") return evidence;
    const { plan, desired, observed } = evidence;
    const rollout = verifiedRollout(plan, desired, observed);
    if (rollout.state !== "planned") return rollout;
    const writerEndpoint = presentValue(observed.database)?.database_endpoint;
    if (typeof writerEndpoint !== "string" || !databaseEndpointPattern.test(writerEndpoint)) {
      return refuse("database-pin-unverified");
    }
    const snapshot = { state: "planned", rollout, writerEndpoint, services: observed.services };
    if (rollout.action !== "reuse") return snapshot;
    const pin = servingDatabase(desired, observed);
    return pin?.endpoint === writerEndpoint
      ? { ...snapshot, servingDatabase: pin }
      : refuse("database-pin-unverified");
  } catch {
    return unverified;
  }
}

/**
 * Plans one rollout. Resolves to `{ state: "planned", action, ... }` when the
 * environment may be provisioned from an existing image or reused as it is,
 * and to `{ state: "refused", reason }` otherwise: the planner's own reason,
 * `image-required` when the head's image must be built first, or
 * `plan-unverified` when the result does not match its observation.
 * @param {{ requested: unknown, live: unknown, inventory?: { observe: (desired: unknown) => unknown } }} input
 */
export async function planPreviewRollout(input = {}) {
  const result = await observePreviewRollout(input);
  return result.state === "planned" ? result.rollout : result;
}
