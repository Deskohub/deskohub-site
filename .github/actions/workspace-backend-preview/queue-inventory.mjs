// Read-only Cloud Tasks inventory for on-demand Workspace previews.
//
// `observePreviewQueues` answers the `queues` part of a
// `PreviewEnvironmentObservation` (packages/workspace-cloud-run) for one PR.
// Cloud Tasks queues carry no labels, so ownership comes from the PR's own
// Alchemy state: a queue belongs to the environment only when the PR's stack
// and stage record it, under the deterministic logical ID below, at its exact
// canonical path, settled and never adopted.
//
// Per topic it reads, in order, and stops at the first doubt:
// 1. the state row's object listing (which also proves the bucket readable)
//    and the row at the listed generation;
// 2. the queue by its exact name, its IAM policy, and the tasks invoker's
//    IAM policy (POST, as getIamPolicy requires; nothing is written);
// 3. only for a queue proven the environment's own and safe, one page of at
//    most one task in the basic view, keeping no task field;
// 4. the row listing again, to confirm the state did not move meanwhile.
// The stage's deploy lease is checked before and after the reads: a live lease means a deploy
// is writing the state, so every topic stays unknown.
//
// It reports `absent` only when the state listing and Cloud Tasks both
// affirm absence, and `present` only for a settled, owned, running queue
// without a queue-level target, with exactly the pilot's enqueuer and act-as
// grants. Everything else is `unknown` with a fixed reason. Redirects are
// refused, no URL a response carries is followed, and no provider message,
// task, name or payload leaves this module.
//
// `observeDrainQueues` runs the same reads before and after direct enqueue
// grants are removed. It does not change grants. It differs only in
// the queue policy, where it also accepts an explicitly empty policy, and in
// the present value, which carries just `pending` and whether the enqueuers
// still hold their grants. Every other check is the normal one.
//
// `observeQueueGrantTargets` runs the drain's reads to plan grant removal.
// Before it reads tasks it also requires the queue policy's etag in canonical
// base64, and its present value adds that etag and the generation of the
// state row it pinned, so a caller can tie a later policy write to exactly
// what it observed.
import { isDeepStrictEqual } from "node:util";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import {
  previewQueueTopics,
  previewCloudTasksAgent,
  previewQueueLogicalIds,
  previewQueueEnqueuers,
  previewQueueRetryConfigs,
  previewSandboxProject as project, remainingPreviewQueues,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { absent, accessTokenPattern, evidenceDigest, fail, hasExactKeys, hasStringFields, isObject, isString, present, Unknown, unknown } from "./inventory-evidence.mjs";
import { canonicalPreviewStage, checkLease, checkResourceRow, listGeneration, previewStageReader, previewStateKey, readObject } from "./preview-state.mjs";
import { checkPolicyEnvelope, checkPolicyGrants, policyEtag, readServiceAccountPolicy } from "./iam-policy.mjs";
import { readResource } from "./provider-read.mjs";

const region = "europe-west1";
export const tasksApi = "https://cloudtasks.googleapis.com/v2";

/** The state object that holds one topic's queue row. */
export const previewQueueStateKey = (environmentId, topic) =>
  previewStateKey(environmentId, previewQueueLogicalIds[topic]);

/** Checks one Alchemy row is this topic's settled, unadopted queue. */
const checkRow = (row, { logicalId, queueId, fullName }) => {
  checkResourceRow(row, { logicalId, resourceType: "GCP.CloudTasks.Queue" });
  const { props, attr } = row;
  if (
    props.queueId !== queueId ||
    props.location !== region ||
    attr.name !== fullName ||
    attr.queueId !== queueId ||
    attr.project !== project ||
    attr.location !== region
  ) {
    return fail("state-foreign");
  }
};

const accountMember = (desired, account) =>
  `serviceAccount:${desired.resources.service_accounts[account]}`;

/** The queue policy grants enqueue to exactly the topic's runtimes. */
const checkQueuePolicy = (policy, topic, desired) => {
  const enqueuers = new Set(
    previewQueueEnqueuers[topic].map((account) => accountMember(desired, account))
  );
  checkPolicyGrants(
    policy,
    { "roles/cloudtasks.enqueuer": { required: enqueuers, permitted: enqueuers } },
    "queue"
  );
};

/**
 * The tasks invoker lets the topic's runtimes act as it, and Cloud Tasks
 * mint its OIDC tokens; only the environment's own runtimes may act as it.
 */
const checkInvokerPolicy = (policy, topic, desired) => {
  const runtimes = new Set(["api", "worker"].map((account) => accountMember(desired, account)));
  const required = new Set(
    previewQueueEnqueuers[topic].map((account) => accountMember(desired, account))
  );
  const agent = new Set([previewCloudTasksAgent]);
  checkPolicyGrants(
    policy,
    {
      "roles/iam.serviceAccountUser": { required, permitted: runtimes },
      "roles/iam.serviceAccountTokenCreator": { required: agent, permitted: agent },
    },
    "invoker"
  );
};

/**
 * During a drain the queue policy is either the normal one, read strictly, or
 * an explicitly empty one: no bindings (an empty list or none at all), a
 * nonempty etag, and no other field. Returns whether the enqueuers hold their
 * grants.
 */
const checkDrainQueuePolicy = (policy, topic, desired) => {
  checkPolicyEnvelope(policy, "queue-unreadable");
  const bindings = policy.bindings ?? [];
  if (bindings.length === 0) {
    if (!isString(policy.etag)) return fail("queue-unreadable");
    return "absent";
  }
  for (const binding of bindings) {
    if (
      !isObject(binding) ||
      !Array.isArray(binding.members) ||
      binding.members.length === 0 ||
      !Object.keys(binding).every((key) => key === "role" || key === "members" || key === "condition")
    ) {
      return fail("queue-unreadable");
    }
  }
  checkQueuePolicy(policy, topic, desired);
  // A set comparison alone would silently combine repeated bindings or members.
  const [binding] = bindings;
  if (bindings.length !== 1 || new Set(binding.members).size !== binding.members.length) {
    return fail("queue-unreadable");
  }
  return "present";
};

/** What each mode accepts of the queue policy and reports of a present queue. */
const normalMode = Object.freeze({
  checkQueuePolicy,
  value: ({ queueId, desired, pending }) => ({
    name: queueId,
    environment_id: desired.environment_id,
    owned: true,
    target_safe: true,
    grants_safe: true,
    running: true,
    pending,
  }),
});

const drainMode = Object.freeze({
  checkQueuePolicy: checkDrainQueuePolicy,
  value: ({ pending, policyFacts }) => ({ pending, enqueuers: policyFacts }),
});

const grantTargetMode = Object.freeze({
  checkQueuePolicy: (policy, topic, desired) => {
    const enqueuers = checkDrainQueuePolicy(policy, topic, desired);
    return { enqueuers, policyEtag: policyEtag(policy.etag, "queue-etag-invalid") };
  },
  value: ({ pending, policyFacts, generation }) => ({
    pending,
    enqueuers: policyFacts.enqueuers,
    policy_etag: policyFacts.policyEtag,
    state_generation: generation,
  }),
});

/** The queue is running, keeps per-task targets, and keeps its retry contract. */
const checkQueue = (queue, topic, fullName) => {
  if (queue.name !== fullName) return fail("queue-conflicting");
  if (queue.state !== "RUNNING") return fail("queue-not-running");
  // A queue-level target would override each task's tagged worker URL or
  // identity; the pilot's queues keep per-task HTTP targets.
  if (queue.httpTarget !== undefined || queue.appEngineRoutingOverride !== undefined) {
    return fail("queue-target-override");
  }
  const retry = previewQueueRetryConfigs[topic];
  if (!retry || !isObject(queue.retryConfig)) return fail("queue-retry-drift");
  for (const [field, value] of Object.entries(retry)) {
    if (queue.retryConfig[field] !== value) return fail("queue-retry-drift");
  }
};

/** Whether the queue holds any task, from one basic page without bodies. */
const readPending = async (request, accessToken, fullName) => {
  const query = new URLSearchParams({
    pageSize: "1",
    responseView: "BASIC",
    fields: "tasks(name),nextPageToken",
  });
  const page = await readResource(request, accessToken, `${tasksApi}/${fullName}/tasks?${query}`, {
    reason: "tasks-unreadable",
  });
  if (!isObject(page) || !Object.keys(page).every((key) => key === "tasks" || key === "nextPageToken")) {
    return fail("tasks-unreadable");
  }
  const { tasks = [], nextPageToken: token = "" } = page;
  if (!Array.isArray(tasks) || !tasks.every(isObject) || typeof token !== "string") {
    return fail("tasks-unreadable");
  }
  return tasks.length > 0 || token.length > 0;
};

const readQueuePolicy = (request, accessToken, fullName) =>
  readResource(request, accessToken, `${tasksApi}/${fullName}:getIamPolicy`, {
    method: "POST",
    body: { options: { requestedPolicyVersion: 3 } },
    reason: "queue-iam-unreadable",
  });

// A deployment can see a partially granted queue only at a known step of
// the protected first grant sequence. Never infer progress from live IAM.
const validProgress = (topic, value) =>
  isObject(value) && hasExactKeys(value, ["etag", "enqueuers"]) &&
  isIamPolicyEtag(value.etag) && Array.isArray(value.enqueuers) &&
  isDeepStrictEqual(value.enqueuers, previewQueueEnqueuers[topic].filter((role) => value.enqueuers.includes(role)));

const matchesPublishingPolicy = (policy, desired, { etag, enqueuers }) => {
  checkPolicyEnvelope(policy, "queue-unreadable");
  if (policy.etag !== etag) return false;
  const bindings = policy.bindings ?? [];
  if (enqueuers.length === 0) return bindings.length === 0;
  const [binding] = bindings;
  return bindings.length === 1 && isObject(binding) && hasExactKeys(binding, ["role", "members"]) &&
    binding.role === "roles/cloudtasks.enqueuer" && Array.isArray(binding.members) &&
    binding.members.length === enqueuers.length &&
    enqueuers.every((role) => binding.members.includes(accountMember(desired, role)));
};

const verifyQueueProgress = async ({ desired, request, accessToken }, topic, expected, serving) => {
  const fullName = `projects/${project}/locations/${region}/queues/${desired.resources.queues[topic]}`;
  const [queue, policy] = await Promise.all([
    readResource(request, accessToken, `${tasksApi}/${fullName}`, { reason: "queue-unreadable" }),
    readQueuePolicy(request, accessToken, fullName),
  ]);
  if (!queue || !policy) return false;
  checkQueue(queue, topic, fullName);
  if (!matchesPublishingPolicy(policy, desired, expected)) return false;
  const pending = await readPending(request, accessToken, fullName);
  return serving || !pending;
};

// Only an empty queue with an unchanged, empty policy may be removed.
export const verifyDrainedQueue = (reader, topic, etag) =>
  verifyQueueProgress(reader, topic, { etag, enqueuers: [] }, false);

// The Alchemy state adapter checks the lease and object generations during
// apply. Before each mutation also verify every queue, policy and empty task
// list against a single snapshot of what this process has written so far.
async function verifyLiveQueues(options, policies, serving) {
  try {
    const reader = previewStageReader(options);
    if (!reader || !isObject(policies) || !hasExactKeys(policies, previewQueueTopics)) return false;
    const saved = structuredClone(policies);
    if (!previewQueueTopics.every((topic) => validProgress(topic, saved[topic]))) return false;
    if (serving && !previewQueueTopics.every((topic) =>
      isDeepStrictEqual(saved[topic].enqueuers, previewQueueEnqueuers[topic]))) return false;
    const results = await Promise.all(
      previewQueueTopics.map((topic) => verifyQueueProgress(reader, topic, saved[topic], serving))
    );
    return results.every(Boolean) && isDeepStrictEqual(policies, saved);
  } catch {
    return false;
  }
}

export const verifyLivePublishingQueues = (reader, policies) => verifyLiveQueues(reader, policies, false);

// Only the two admission changes run with tasks still in flight. All
// publishers must remain exactly as declared while that happens.
export const verifyLiveServingQueues = (reader, policies) => verifyLiveQueues(reader, policies, true);

export const verifyLiveDrainQueues = async (reader, policies) =>
  hasStringFields(policies, previewQueueTopics) &&
  verifyLivePublishingQueues(reader, Object.fromEntries(
    previewQueueTopics.map((topic) => [topic, { etag: policies[topic], enqueuers: [] }])
  ));

// During teardown the state store already holds the lease. Verify the
// remaining queues by their original policy etag and read back a precise
// NOT_FOUND for every earlier topic. No retired name may be reused.
export async function verifyPostDrainQueues(options, progress) {
  try {
    const reader = previewStageReader(options);
    if (!reader || !isObject(progress)) return false;
    const remaining = remainingPreviewQueues(Object.keys(progress));
    if (!remaining || !hasExactKeys(progress, remaining)) return false;
    const checks = await Promise.all(previewQueueTopics.map(async (topic) => {
      if (remaining.includes(topic)) {
        const expected = progress[topic];
        return validProgress(topic, expected) && expected.enqueuers.length === 0 &&
          await verifyDrainedQueue(reader, topic, expected.etag);
      }
      const queue = reader.desired.resources.queues[topic];
      const url = `${tasksApi}/projects/${project}/locations/${region}/queues/${queue}`;
      return await readResource(reader.request, reader.accessToken, url, { reason: "queue-unreadable" }) === undefined;
    }));
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

const observeQueue = async ({ topic, desired, accessToken, request, invokerPolicy, mode }) => {
  const queueId = desired.resources.queues[topic];
  const fullName = `projects/${project}/locations/${region}/queues/${queueId}`;
  const { state } = desired.resources;
  const key = previewQueueStateKey(desired.environment_id, topic);
  const logicalId = previewQueueLogicalIds[topic];

  const generation = await listGeneration(request, accessToken, state.bucket, key);
  const [row, queue] = await Promise.all([
    generation === undefined
      ? undefined
      : readObject(request, accessToken, state.bucket, key, generation),
    readResource(request, accessToken, `${tasksApi}/${fullName}`, { reason: "queue-unreadable" }),
  ]);
  // Only the journaled deleting marker can accompany confirmed absence.
  // If the queue still exists, check for work that lost its database.
  const interrupted = mode.marker?.topic === topic;
  if (interrupted) {
    if (!generation || generation !== mode.marker.generation ||
        row?.status !== "deleting" || evidenceDigest(row) !== mode.marker.digest) return fail("state-interrupted");
    checkRow({ ...row, status: "created" }, { logicalId, queueId, fullName });
    if (queue === undefined) {
      if (generation !== await listGeneration(request, accessToken, state.bucket, key)) return fail("state-changing");
      return absent();
    }
  }
  if (generation === undefined) {
    // A queue the stage does not record is never adopted as the PR's own.
    if (queue !== undefined) return fail("queue-unowned");
    const after = await listGeneration(request, accessToken, state.bucket, key);
    return after === undefined ? absent() : fail("state-changing");
  }
  if (!interrupted) checkRow(row, { logicalId, queueId, fullName });
  if (queue === undefined) return fail("state-stale");
  checkQueue(queue, topic, fullName);

  const [queuePolicy, invoker] = await Promise.all([
    readQueuePolicy(request, accessToken, fullName),
    invokerPolicy(),
  ]);
  if (queuePolicy === undefined) return fail("queue-iam-unreadable");
  const policyFacts = mode.checkQueuePolicy(queuePolicy, topic, desired);
  checkInvokerPolicy(invoker, topic, desired);

  // Only now is the queue proven this environment's own.
  const pending = await readPending(request, accessToken, fullName);
  const after = await listGeneration(request, accessToken, state.bucket, key);
  if (after !== generation) return fail("state-changing");

  if (interrupted && !pending) return fail("state-interrupted");
  return present(mode.value({ queueId, desired, pending, policyFacts, generation }));
};

/** Runs `read` once, on first use, and shares its result or failure. */
const once = (read) => {
  let pending;
  return () => (pending ??= read());
};

const reasonOf = (error, fallback) => (error instanceof Unknown ? error.reason : fallback);

const observeQueues = async ({ desired, accessToken, request, now, mode }) => {
  const all = (reason) =>
    Object.fromEntries(previewQueueTopics.map((topic) => [topic, unknown(reason)]));
  const canonical = canonicalPreviewStage(desired);
  if (!canonical || Object.keys(canonical.resources.queues).join() !== previewQueueTopics.join()) {
    return all("desired-invalid");
  }
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) {
    return all("credentials-invalid");
  }
  if (typeof request !== "function" || typeof now !== "function") {
    return all("request-invalid");
  }
  try {
    await checkLease({ request, accessToken, state: canonical.resources.state, now });
  } catch (error) {
    return all(reasonOf(error, "state-unreadable"));
  }
  const invokerEmail = canonical.resources.service_accounts["tasks-invoker"];
  const invokerPolicy = once(() =>
    readServiceAccountPolicy(request, accessToken, invokerEmail, "invoker-unreadable")
  );
  const entries = await Promise.all(
    previewQueueTopics.map(async (topic) => {
      try {
        return [
          topic,
          await observeQueue({
            topic,
            desired: canonical,
            accessToken,
            request,
            invokerPolicy,
            mode,
          }),
        ];
      } catch (error) {
        return [topic, unknown(reasonOf(error, "queue-unreadable"))];
      }
    })
  );
  try {
    await checkLease({ request, accessToken, state: canonical.resources.state, now });
  } catch (error) {
    return all(reasonOf(error, "state-unreadable"));
  }
  return Object.fromEntries(entries);
};

/**
 * Reads the PR's own Cloud Tasks queues and returns evidence per canonical
 * topic, in the shape `planPreviewEnvironment` validates. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request?: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<string, import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>>}
 */
export const observePreviewQueues = async ({ desired, accessToken, request = fetch, now = Date.now }) =>
  observeQueues({ desired, accessToken, request, now, mode: normalMode });

/**
 * Reads the PR's own Cloud Tasks queues for closure's drain, with the same
 * reads, ownership, state, routing and invoker checks as
 * `observePreviewQueues`. The queue policy may be the normal enqueuer grants
 * or explicitly empty, and a present queue reports only
 * `{ pending, enqueuers: "present" | "absent" }`. `request` must be given.
 * Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<string, import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>>}
 */
export const observeDrainQueues = async (options) => {
  const { desired, accessToken, request, now = Date.now } = options ?? {};
  return observeQueues({ desired, accessToken, request, now, mode: drainMode });
};

/**
 * Reads the PR's own Cloud Tasks queues to plan the removal of direct enqueue
 * grants, with exactly the reads and checks of `observeDrainQueues`. A
 * present queue reports only `{ pending, enqueuers: "present" | "absent",
 * policy_etag, state_generation }`: the queue policy's canonical base64 etag,
 * checked before any task is read, and the generation of the queue's state
 * row, pinned before the reads and confirmed after them. `request` must be
 * given. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<string, import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>>}
 */
export const observeQueueGrantTargets = async (options) => {
  const { desired, accessToken, request, now = Date.now } = options ?? {};
  return observeQueues({ desired, accessToken, request, now, mode: grantTargetMode });
};

// A separate entry point so a marker supplied by an ordinary caller
// cannot change the meaning of the existing queue or closure reads.
export const observeQueuesAfterInterruptedDelete = ({ desired, accessToken, request, now = Date.now }, marker) =>
  observeQueues({ desired, accessToken, request, now, mode: { ...grantTargetMode, marker } });
