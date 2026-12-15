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
import {
  previewEnvironmentQueueTopics,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { parseJson, readBounded, absent, accessTokenPattern, fail, isObject, isString, present, Unknown, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";

const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const region = "europe-west1";
const storageApi = "https://storage.googleapis.com/storage/v1";
const tasksApi = "https://cloudtasks.googleapis.com/v2";
const iamApi = "https://iam.googleapis.com/v1";
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

/** The canonical topics, in the order the desired environment lists them. */
export const previewQueueTopics = Object.keys(previewEnvironmentQueueTopics);

const pascal = (suffix) =>
  suffix
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");

/**
 * The logical ID each topic's queue must have in the per-PR stack
 * (`previewEnvironmentState.stack`, stage = environment ID), e.g.
 * `PreviewEnvironmentQueueCacheInvalidation`. The stack declares each queue
 * at the top level, so its row's FQN is the logical ID itself.
 */
export const previewQueueLogicalIds = Object.freeze(
  Object.fromEntries(
    Object.entries(previewEnvironmentQueueTopics).map(([topic, suffix]) => [
      topic,
      `PreviewEnvironmentQueue${pascal(suffix)}`,
    ])
  )
);

/**
 * The runtimes that enqueue each topic, as in the manual pilot: only the API
 * books holds, so only it schedules their cleanup; only workers plan
 * automation units; both publish payments and cache invalidations. Each must
 * hold `roles/cloudtasks.enqueuer` on that queue alone and
 * `roles/iam.serviceAccountUser` on the environment's tasks invoker.
 */
export const previewQueueEnqueuers = Object.freeze({
  "workspace-cache-invalidation": Object.freeze(["api", "worker"]),
  "workspace-email-automation-unit": Object.freeze(["worker"]),
  "workspace-paid-fulfillment": Object.freeze(["api", "worker"]),
  "workspace-late-payment-recovery": Object.freeze(["api", "worker"]),
  "workspace-reservation-hold-cleanup": Object.freeze(["api"]),
});

/** Retry settings a queue must keep exactly, by topic. */
const requiredRetry = {
  // The hold cleanup retries for one hour after the hold's expiry
  // (holdCleanupRetryDuration in packages/workspace-infrastructure).
  "workspace-reservation-hold-cleanup": { maxRetryDuration: "3600s" },
};

/** The state object that holds one topic's queue row. */
export const previewQueueStateKey = (environmentId, topic) =>
  `${previewEnvironmentState.stack}/${environmentId}/${previewQueueLogicalIds[topic]}.json`;

const leaseKey = (environmentId) =>
  `${previewEnvironmentState.stack}/${environmentId}/__lease__.json`;

const cloudTasksAgent = `serviceAccount:service-${projectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`;
const publicMembers = new Set(["allUsers", "allAuthenticatedUsers"]);
const generationPattern = /^[1-9][0-9]{0,19}$/;
const interruptedStatuses = new Set(["creating", "updating", "deleting", "replacing", "replaced"]);
const settledStatuses = new Set(["created", "updated"]);
const migratedLease = "migrated:dynamodb";

const call = async (request, accessToken, url, { method = "GET", body, reason }) => {
  let response;
  try {
    response = await request(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Inventory",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail(reason);
  }
  if (
    !(response instanceof Response) ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response?.body?.cancel?.().catch(() => {});
    return fail(reason);
  }
  try {
    const bytes = await readBounded(response, maxBodyBytes, reason);
    return { status: response.status, body: parseJson(bytes, reason) };
  } catch {
    return fail(reason);
  }
};

/** A 200 JSON object, or `undefined` for Google's own NOT_FOUND only. */
const readResource = async (request, accessToken, url, options) => {
  const { status, body } = await call(request, accessToken, url, options);
  if (status === 404) {
    return body?.error?.code === 404 && body?.error?.status === "NOT_FOUND"
      ? undefined
      : fail(options.reason);
  }
  if (status !== 200 || !isObject(body)) return fail(options.reason);
  return body;
};

/**
 * The generation of the one object named `key`, or `undefined` when a
 * successful listing of the bucket shows none. A missing or unreadable
 * bucket never reads as an absent object.
 */
const listGeneration = async (request, accessToken, bucket, key) => {
  const query = new URLSearchParams({
    prefix: key,
    maxResults: "10",
    fields: "items(name,generation),nextPageToken",
  });
  const { status, body } = await call(
    request,
    accessToken,
    `${storageApi}/b/${encodeURIComponent(bucket)}/o?${query}`,
    { reason: "state-unreadable" }
  );
  if (status !== 200 || !isObject(body) || body.nextPageToken !== undefined) {
    return fail("state-unreadable");
  }
  const { items = [] } = body;
  if (!Array.isArray(items) || !items.every((item) => isObject(item) && isString(item.name))) {
    return fail("state-unreadable");
  }
  const matches = items.filter((item) => item.name === key);
  if (matches.length === 0) return undefined;
  const generation = String(matches[0].generation ?? "");
  if (matches.length !== 1 || !generationPattern.test(generation)) {
    return fail("state-unreadable");
  }
  return generation;
};

const readObject = async (request, accessToken, bucket, key, generation) => {
  const query = new URLSearchParams({ alt: "media", generation });
  const { status, body } = await call(
    request,
    accessToken,
    `${storageApi}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}?${query}`,
    { reason: "state-unreadable" }
  );
  // The listing named this generation; losing it means the state moved.
  if (status === 404) return fail("state-changing");
  if (status !== 200) return fail("state-unreadable");
  return body;
};

/** Fails while a deploy holds the stage's lease. */
const checkLease = async ({ request, accessToken, state, now }) => {
  const key = leaseKey(state.stage);
  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return;
  const lease = await readObject(request, accessToken, state.bucket, key, generation);
  if (!isObject(lease) || !isString(lease.token) || !Number.isFinite(lease.expiresAt)) {
    return fail("state-malformed");
  }
  // A migrated stage keeps its rows elsewhere; this bucket no longer rules.
  if (lease.token === migratedLease) return fail("state-unreadable");
  if (lease.expiresAt > now()) return fail("state-busy");
};

/** Checks one Alchemy row is this topic's settled, unadopted queue. */
const checkRow = (row, { logicalId, queueId, fullName }) => {
  if (!isObject(row) || (row.kind !== undefined && row.kind !== "resource")) {
    return fail("state-malformed");
  }
  if (interruptedStatuses.has(row.status)) return fail("state-interrupted");
  if (!settledStatuses.has(row.status)) return fail("state-malformed");
  if ("adopting" in row || "adoptionBlocked" in row) return fail("state-adopted");
  if (
    row.resourceType !== "GCP.CloudTasks.Queue" ||
    row.logicalId !== logicalId ||
    row.fqn !== logicalId ||
    (row.namespace !== undefined && row.namespace !== null) ||
    (row.providerMode !== undefined && row.providerMode !== "live") ||
    (row.removalPolicy !== undefined && row.removalPolicy !== "destroy")
  ) {
    return fail("state-foreign");
  }
  const { props, attr } = row;
  if (
    !isObject(props) ||
    !isObject(attr) ||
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

/**
 * Checks every binding of a policy: unconditional, no public member, no
 * other environment's account, and only roles in `allowed`, each naming
 * exactly or at least the members it requires.
 */
const checkPolicy = (policy, allowed, prefix) => {
  if (!isObject(policy)) return fail(`${prefix}-unreadable`);
  const bindings = policy.bindings ?? [];
  if (!Array.isArray(bindings)) return fail(`${prefix}-unreadable`);
  const granted = new Map();
  for (const binding of bindings) {
    if (!isObject(binding) || !isString(binding.role) || !Array.isArray(binding.members)) {
      return fail(`${prefix}-unreadable`);
    }
    for (const member of binding.members) {
      if (!isString(member)) return fail(`${prefix}-unreadable`);
      if (publicMembers.has(member)) return fail(`${prefix}-public`);
    }
    if (binding.condition !== undefined || !Object.hasOwn(allowed, binding.role)) {
      return fail(`${prefix}-grants-foreign`);
    }
    const members = granted.get(binding.role) ?? new Set();
    for (const member of binding.members) members.add(member);
    granted.set(binding.role, members);
  }
  for (const [role, { required, permitted }] of Object.entries(allowed)) {
    const members = granted.get(role) ?? new Set();
    if ([...members].some((member) => !permitted.has(member))) {
      return fail(`${prefix}-grants-foreign`);
    }
    if ([...required].some((member) => !members.has(member))) {
      return fail(`${prefix}-grants-missing`);
    }
  }
};

const accountMember = (desired, account) =>
  `serviceAccount:${desired.resources.service_accounts[account]}`;

/** The queue policy grants enqueue to exactly the topic's runtimes. */
const checkQueuePolicy = (policy, topic, desired) => {
  const enqueuers = new Set(
    previewQueueEnqueuers[topic].map((account) => accountMember(desired, account))
  );
  checkPolicy(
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
  const agent = new Set([cloudTasksAgent]);
  checkPolicy(
    policy,
    {
      "roles/iam.serviceAccountUser": { required, permitted: runtimes },
      "roles/iam.serviceAccountTokenCreator": { required: agent, permitted: agent },
    },
    "invoker"
  );
};

const drainPolicyKeys = new Set(["version", "etag", "bindings"]);
const policyVersions = new Set([0, 1, 3]);

/**
 * During a drain the queue policy is either the normal one, read strictly, or
 * an explicitly empty one: no bindings (an empty list or none at all), a
 * nonempty etag, and no other field. Returns whether the enqueuers hold their
 * grants.
 */
const checkDrainQueuePolicy = (policy, topic, desired) => {
  if (!isObject(policy)) return fail("queue-unreadable");
  if (
    !Object.keys(policy).every((key) => drainPolicyKeys.has(key)) ||
    (Object.hasOwn(policy, "version") && !policyVersions.has(policy.version)) ||
    (Object.hasOwn(policy, "bindings") && !Array.isArray(policy.bindings))
  ) {
    return fail("queue-unreadable");
  }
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

const maxEtagLength = 256;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The queue policy's etag, only when it is canonical standard base64 of at
 * least one byte: bounded, without whitespace, and re-encoding to itself.
 */
const canonicalEtag = (etag) => {
  if (
    typeof etag !== "string" ||
    etag.length === 0 ||
    etag.length > maxEtagLength ||
    !base64Pattern.test(etag)
  ) {
    return fail("queue-etag-invalid");
  }
  const bytes = Buffer.from(etag, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== etag) return fail("queue-etag-invalid");
  return etag;
};

const grantTargetMode = Object.freeze({
  checkQueuePolicy: (policy, topic, desired) => {
    const enqueuers = checkDrainQueuePolicy(policy, topic, desired);
    return { enqueuers, policyEtag: canonicalEtag(policy.etag) };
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
  const retry = requiredRetry[topic];
  if (retry) {
    if (!isObject(queue.retryConfig)) return fail("queue-retry-drift");
    for (const [field, value] of Object.entries(retry)) {
      if (queue.retryConfig[field] !== value) return fail("queue-retry-drift");
    }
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
  if (page === undefined) return fail("tasks-unreadable");
  const { tasks = [], nextPageToken: token = "" } = page;
  if (!Array.isArray(tasks) || !tasks.every(isObject) || typeof token !== "string") {
    return fail("tasks-unreadable");
  }
  return tasks.length > 0 || token.length > 0;
};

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
  if (generation === undefined) {
    // A queue the stage does not record is never adopted as the PR's own.
    if (queue !== undefined) return fail("queue-unowned");
    const after = await listGeneration(request, accessToken, state.bucket, key);
    return after === undefined ? absent() : fail("state-changing");
  }
  checkRow(row, { logicalId, queueId, fullName });
  if (queue === undefined) return fail("state-stale");
  checkQueue(queue, topic, fullName);

  const [queuePolicy, invoker] = await Promise.all([
    readResource(request, accessToken, `${tasksApi}/${fullName}:getIamPolicy`, {
      method: "POST",
      body: { options: { requestedPolicyVersion: 3 } },
      reason: "queue-iam-unreadable",
    }),
    invokerPolicy(),
  ]);
  if (queuePolicy === undefined) return fail("queue-iam-unreadable");
  const policyFacts = mode.checkQueuePolicy(queuePolicy, topic, desired);
  checkInvokerPolicy(invoker, topic, desired);

  // Only now is the queue proven this environment's own.
  const pending = await readPending(request, accessToken, fullName);
  const after = await listGeneration(request, accessToken, state.bucket, key);
  if (after !== generation) return fail("state-changing");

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
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.project !== project ||
    canonical.resources.region !== region ||
    canonical.resources.state.bucket !== previewEnvironmentState.bucket ||
    canonical.resources.state.stack !== previewEnvironmentState.stack ||
    canonical.resources.state.stage !== canonical.environment_id ||
    Object.keys(canonical.resources.queues).join() !== previewQueueTopics.join()
  ) {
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
  const invokerPolicy = once(async () => {
    const query = new URLSearchParams({ "options.requestedPolicyVersion": "3" });
    const policy = await readResource(
      request,
      accessToken,
      `${iamApi}/projects/${project}/serviceAccounts/${encodeURIComponent(invokerEmail)}:getIamPolicy?${query}`,
      { method: "POST", reason: "invoker-unreadable" }
    );
    return policy === undefined ? fail("invoker-unreadable") : policy;
  });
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
