// Read-only reconcile plan for one PR's on-demand Workspace preview.
//
// A later approved stage calls `planPreviewEnvironment` with the request it
// was approved for, its own fresh read of the live PR, and an authoritative
// inventory of what the sandbox and the integrations hold. The plan says
// whether that stage may reuse the environment, must wait, must provision or
// must stop. It never approves anything, writes nothing and never trusts
// evidence the request carries: the desired identity comes from the live PR,
// and evidence comes only from the inventory.
//
// `previewProviderInventory` in .github/actions/workspace-backend-preview
// checks integrations and sandbox resources against a stable per-PR build
// record. An unconfigured build source always blocks reuse and provisioning.
import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "./preview-environment.mjs";
import { previewDeploymentIdPattern } from "./preview-identity.mjs";

/** Live resolver reasons that mean the PR could not be verified. */
const unverifiedLiveReasons = new Set([
  "pr-unreadable",
  "labels-unreadable",
  "pr-changing",
]);

const shaPattern = /^[0-9a-f]{40}$/;
const serviceRoles = ["api", "tasks-worker", "scheduler-worker"];
const queueFlags = ["owned", "target_safe", "grants_safe", "running", "pending"];
const queueFields = ["name", "environment_id", ...queueFlags];
const queueComponent = (topic) => `queue:${topic}`;

/**
 * @typedef {{ state: "present", value: unknown } | { state: "absent" } | { state: "unknown", reason?: string }} Evidence
 * @typedef {{
 *   frontend: Evidence,
 *   database: Evidence,
 *   image: Evidence,
 *   builds: Evidence,
 *   services: Record<string, Evidence>,
 *   queues: Record<string, Evidence>,
 * }} PreviewEnvironmentObservation
 * `builds` must be present with a storage generation and an explicit
 * `in_flight` array. The sole writer must claim that same generation before
 * acting. An absent record cannot establish that no build is running.
 * `queues` has exactly one entry per topic of `desired.resources.queues`. A
 * present queue reports `{ name, environment_id, owned, target_safe,
 * grants_safe, running, pending }`. Ownership comes from the environment’s
 * Alchemy state row for the exact queue ID. `target_safe` rules out queue-level
 * overrides only. Individual task destinations are not inspected. `grants_safe`
 * covers direct enqueue, act-as and token creator grants. `pending` indicates
 * a task or another page of results.
 * An inventory answers with a {@link PreviewEnvironmentObservation}. The
 * plan validates whatever it returns, so its type is left open.
 * @typedef {{ observe: (desired: ReturnType<typeof desiredPreviewEnvironment>) => unknown }} PreviewEnvironmentInventory
 */

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value) => typeof value === "string" && value.length > 0;

const matches = (pattern, value) => isString(value) && pattern.test(value);
const branchId = /^br-[a-z0-9-]{1,70}$/;
const digest = /^sha256:[0-9a-f]{64}$/;

const validators = {
  frontend: (value) =>
    isObject(value) &&
    matches(previewDeploymentIdPattern, value.deployment_id) &&
    isString(value.git_ref) &&
    matches(shaPattern, value.commit_sha) &&
    typeof value.ready === "boolean",
  database: (value) =>
    isObject(value) &&
    matches(branchId, value.branch_id) &&
    isString(value.branch_name) &&
    typeof value.integration_owned === "boolean",
  image: (value) =>
    isObject(value) &&
    isString(value.tag) &&
    matches(digest, value.digest) &&
    isObject(value.labels),
  builds: (value) =>
    isObject(value) &&
    matches(/^[1-9][0-9]{0,19}$/, value.generation) &&
    Array.isArray(value.in_flight) &&
    value.in_flight.every(
      (build) =>
        isObject(build) &&
        isString(build.environment_id) &&
        matches(shaPattern, build.head_sha)
    ),
  service: (value) =>
    isObject(value) &&
    isString(value.name) &&
    typeof value.ready === "boolean" &&
    isObject(value.labels) &&
    matches(shaPattern, value.commit_sha) &&
    matches(digest, value.image_digest) &&
    matches(previewDeploymentIdPattern, value.deployment_id) &&
    matches(branchId, value.database_branch_id) &&
    matches(/^b-[0-9a-f]{12}$/, value.branch_tag),
  queue: (value) =>
    isObject(value) &&
    Object.keys(value).length === queueFields.length &&
    queueFields.every((field) => Object.hasOwn(value, field)) &&
    matches(/^[a-z][a-z0-9-]{0,99}$/, value.name) &&
    isString(value.environment_id) &&
    queueFlags.every((field) => typeof value[field] === "boolean"),
};

/**
 * Normalizes one evidence entry. Absence counts only when the inventory
 * affirms it; anything missing or malformed is unknown.
 * @returns {Evidence}
 */
const readEvidence = (entry, valid) => {
  if (!isObject(entry)) return { state: "unknown", reason: "missing" };
  if (entry.state === "absent" && !("value" in entry)) return { state: "absent" };
  if (entry.state === "present" && valid(entry.value)) {
    return { state: "present", value: entry.value };
  }
  if (entry.state === "unknown") {
    return { state: "unknown", reason: String(entry.reason ?? "unreadable") };
  }
  return { state: "unknown", reason: "malformed" };
};

const labelsOwnedBy = (labels, desired) =>
  Object.entries(desired.resources.labels).every(
    ([key, value]) => labels[key] === value
  );

const outcome = (action, reason, context, extra = {}) => ({
  action,
  reason,
  // The plan only describes work. Provisioning still needs the stage's own
  // approval gate; nothing here grants it.
  requires_approval: action === "provision",
  ...context,
  ...extra,
});

/**
 * Plans one PR's preview environment. Resolves to an object whose `action`
 * is one of:
 * - `stop`: the live PR no longer asks for this request; do no work.
 * - `refuse`: evidence is unreadable, unknown, inconsistent or foreign;
 *   do no work and let an operator check.
 * - `wait`: a build of this environment is in flight, the integration
 *   owned frontend or database is not ready at the head yet, or the
 *   environment needs a change while its own queues still hold tasks.
 * - `reuse`: every resource is verified ready at the head and bound to the
 *   head's deployment and database, and every queue is present, owned and
 *   safe; build nothing. Queued tasks do not block reuse, since nothing
 *   changes.
 * - `provision`: own resources are confirmed absent or stale and the
 *   environment's queues are drained; build only if `build_image`, after the
 *   stage's approval.
 * @param {{ requested: unknown, live: unknown, inventory?: PreviewEnvironmentInventory }} input
 */
export const planPreviewEnvironment = async ({
  requested,
  live,
  inventory,
}) => {
  if (
    !isObject(requested) ||
    !/^[1-9][0-9]{0,8}$/.test(String(requested.pr_number)) ||
    !matches(shaPattern, requested.head_sha)
  ) {
    return outcome("refuse", "request-invalid", {});
  }
  if (!isObject(live) || typeof live.ok !== "boolean") {
    return outcome("refuse", "live-unverified", {});
  }
  if (!live.ok) {
    return unverifiedLiveReasons.has(live.reason) || !isString(live.reason)
      ? outcome("refuse", "live-unverified", { live_reason: live.reason })
      : outcome("stop", live.reason, {});
  }
  const current = live.request;
  if (
    !isObject(current) ||
    String(current.repository_id) !== String(requested.repository_id) ||
    String(current.pr_number) !== String(requested.pr_number)
  ) {
    return outcome("refuse", "request-mismatch", {});
  }
  if (current.head_sha !== requested.head_sha) {
    return outcome("stop", "head-moved", {});
  }
  if (current.head_ref !== requested.head_ref) {
    return outcome("stop", "head-ref-moved", {});
  }

  let desired;
  try {
    desired = desiredPreviewEnvironment(current);
  } catch {
    return outcome("refuse", "request-invalid", {});
  }
  if (
    requested.environment !== undefined &&
    JSON.stringify(requested.environment) !== JSON.stringify(desired)
  ) {
    return outcome("refuse", "identity-mismatch", {});
  }
  const context = {
    environment_id: desired.environment_id,
    head_sha: desired.version.head_sha,
    head_ref: desired.branch.head_ref,
    // Demand comes from the live PR, so a flow edit since the request is
    // honoured without another build of the same head.
    demand: current.demand,
    flows: current.flows,
    run_e2e: current.run_e2e,
  };

  if (!inventory || typeof inventory.observe !== "function") {
    return outcome("refuse", "no-authoritative-inventory", context);
  }
  let observed;
  try {
    observed = await inventory.observe(desired);
  } catch {
    return outcome("refuse", "inventory-unreadable", context);
  }
  if (!isObject(observed)) {
    return outcome("refuse", "inventory-unreadable", context);
  }

  const frontend = readEvidence(observed.frontend, validators.frontend);
  const database = readEvidence(observed.database, validators.database);
  const image = readEvidence(observed.image, validators.image);
  const builds = observed.builds?.state === "absent"
    ? { state: "unknown", reason: "build-record-missing" }
    : readEvidence(observed.builds, validators.builds);
  const services = Object.fromEntries(
    serviceRoles.map((role) => [
      role,
      readEvidence(
        isObject(observed.services) ? observed.services[role] : undefined,
        validators.service
      ),
    ])
  );
  const desiredQueues = desired.resources.queues;
  const queueTopics = Object.keys(desiredQueues);
  const observedQueues = isObject(observed.queues) ? observed.queues : {};
  const queues = Object.fromEntries(
    queueTopics.map((topic) => [
      topic,
      readEvidence(
        Object.hasOwn(observedQueues, topic) ? observedQueues[topic] : undefined,
        validators.queue
      ),
    ])
  );
  const evidence = {
    frontend,
    database,
    image,
    builds,
    ...services,
  };
  // The topic set must be exactly the environment's. A missing map or an
  // unexpected topic is unknown; the topic names it carries are not echoed.
  if (!isObject(observed.queues)) {
    evidence.queues = { state: "unknown", reason: "missing" };
  } else {
    for (const topic of queueTopics) {
      evidence[queueComponent(topic)] = queues[topic];
    }
  }
  if (
    isObject(observed.queues) &&
    Object.keys(observed.queues).some((topic) => !Object.hasOwn(desiredQueues, topic))
  ) {
    evidence.queues = { state: "unknown", reason: "unexpected-topic" };
  }

  const foreign = [];
  const inconsistent = [];
  for (const role of serviceRoles) {
    const service = services[role];
    if (service.state !== "present") continue;
    const value = service.value;
    if (
      value.name !== desired.resources.services[role] ||
      !labelsOwnedBy(value.labels, desired)
    ) {
      foreign.push(role);
    } else if (
      value.labels[previewEnvironmentLabels.commit] !== value.commit_sha
    ) {
      inconsistent.push(role);
    }
  }
  if (image.state === "present") {
    if (!labelsOwnedBy(image.value.labels, desired)) foreign.push("image");
    else if (
      image.value.tag !== desired.version.image_tag ||
      image.value.labels[previewEnvironmentLabels.commit] !== desired.version.head_sha
    ) {
      inconsistent.push("image");
    }
  }
  if (database.state === "present") {
    if (!database.value.integration_owned) foreign.push("database");
    else if (database.value.branch_name !== desired.branch.neon_branch_name) {
      inconsistent.push("database");
    }
  }
  if (
    frontend.state === "present" &&
    frontend.value.git_ref !== desired.branch.vercel_git_branch
  ) {
    inconsistent.push("frontend");
  }
  if (
    builds.state === "present" &&
    builds.value.in_flight.some(
      (build) => build.environment_id !== desired.environment_id
    )
  ) {
    foreign.push("builds");
  }
  const unsafe = [];
  for (const topic of queueTopics) {
    const queue = queues[topic];
    if (queue.state !== "present") continue;
    const value = queue.value;
    const component = queueComponent(topic);
    if (value.name !== desiredQueues[topic] || !value.owned) {
      foreign.push(component);
    } else if (value.environment_id !== desired.environment_id) {
      inconsistent.push(component);
    } else {
      const reason = !value.target_safe
        ? "unsafe-target"
        : !value.grants_safe
          ? "unsafe-grants"
          : !value.running
            ? "not-running"
            : undefined;
      if (reason) unsafe.push({ component, reason });
    }
  }
  if (foreign.length > 0) {
    return outcome("refuse", "foreign-evidence", context, { foreign });
  }
  if (inconsistent.length > 0) {
    return outcome("refuse", "inconsistent-evidence", context, {
      inconsistent,
    });
  }
  if (unsafe.length > 0) {
    return outcome("refuse", "unsafe-evidence", context, { unsafe });
  }
  const unknown = Object.entries(evidence)
    .filter(([, entry]) => entry.state === "unknown")
    .map(([component, entry]) => ({ component, reason: entry.reason }));
  if (unknown.length > 0) {
    return outcome("refuse", "evidence-unknown", context, { unknown });
  }

  const inFlight = builds.value.in_flight;
  if (inFlight.some((build) => build.head_sha === desired.version.head_sha)) {
    return outcome("wait", "build-in-flight", context);
  }
  if (inFlight.length > 0) {
    // One writer per environment: let the older build finish or be cancelled
    // before building the new head.
    return outcome("wait", "stale-build-in-flight", context);
  }
  if (frontend.state === "absent" || !frontend.value.ready) {
    return outcome("wait", "frontend-pending", context);
  }
  if (frontend.value.commit_sha !== desired.version.head_sha) {
    return outcome("wait", "frontend-not-at-head", context);
  }
  if (database.state === "absent") {
    return outcome("wait", "database-pending", context);
  }

  const stale = [];
  for (const role of serviceRoles) {
    const service = services[role];
    if (service.state === "absent") {
      stale.push({ component: role, reason: "absent" });
      continue;
    }
    const value = service.value;
    const reason = !value.ready
      ? "not-ready"
      : value.commit_sha !== desired.version.head_sha
        ? "other-commit"
        : image.state !== "present" ||
            value.image_digest !== image.value.digest
          ? "other-image"
          : value.deployment_id !== frontend.value.deployment_id
            ? "other-deployment"
            : value.database_branch_id !== database.value.branch_id
              ? "other-database"
              : value.branch_tag !== desired.branch.backend_branch_tag
                ? "other-branch"
                : undefined;
    if (reason) stale.push({ component: role, reason });
  }
  const pending = [];
  for (const topic of queueTopics) {
    const queue = queues[topic];
    if (queue.state === "absent") {
      stale.push({ component: queueComponent(topic), reason: "absent" });
    } else if (queue.value.pending) {
      pending.push(queueComponent(topic));
    }
  }
  if (stale.length === 0) {
    return outcome("reuse", "ready", context, {
      deployment_id: frontend.value.deployment_id,
      database_branch_id: database.value.branch_id,
      image_digest: image.value.digest,
    });
  }
  if (pending.length > 0) {
    // Changing a service or queue while its tasks wait could deliver them to
    // a half-built environment: let the environment's own queues drain first.
    return outcome("wait", "queue-draining", context, { pending });
  }
  return outcome("provision", "backend-not-ready", context, {
    stale,
    build_generation: builds.value.generation,
    build_image: image.state === "absent",
    deployment_id: frontend.value.deployment_id,
    database_branch_id: database.value.branch_id,
    desired,
  });
};
