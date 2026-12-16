// Read-only Alchemy state of one PR's direct queue enqueue grants.
//
// `readQueueGrantState` ties a complete `observeQueueGrantTargets` sample to
// the per-PR stage's `GCP.IAM.Member` rows for each topic's enqueuers. Per
// topic it returns the canonical enqueuers (`api`, `worker`) whose grant rows
// are present, each mapped to the stable GCS generation of its row, or `{}`
// when the queue is absent or its enqueuers hold no grant. It never reports a
// partial topic: a queue with grants needs a row for every enqueuer, and a
// missing queue or empty policy needs every enqueuer's row to be missing.
//
// A present row must sit at the top level of the stack under its exact
// logical ID, settled and without adoption markers, with no bindings, and with
// exactly the props the declaration passes and the attributes the installed
// provider records for them: the queue's canonical name, the enqueuer role
// and the environment's own runtime account.
//
// The stage's deploy lease is checked before and after the reads, and every
// grant key, missing ones included, is listed again at the end, so a deploy
// that moved the state meanwhile reads as doubt. It only reads the state
// bucket through the injected transport, never writes, and returns
// `undefined` on any doubt. No provider message or payload leaves it.
import {
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import {
  checkLease,
  checkResourceRow,
  listGeneration,
  noGrants,
  previewStageReader,
  previewStateKey,
  readObject,
} from "./preview-state.mjs";

const resourceType = "GCP.IAM.Member";
const enqueuerRole = "roles/cloudtasks.enqueuer";
// The installed provider records its props as its attributes, unchanged.
const memberKeys = ["kind", "name", "role", "member"];
const enqueuerStates = new Set(["present", "absent"]);

/**
 * Whether each topic expects its enqueuers' grants, from a complete sample:
 * every canonical topic and no other, each absent or present with a known
 * enqueuer state. Any unknown topic fails.
 */
const expectedGrants = (queues) => {
  if (!isObject(queues) || !hasExactKeys(queues, previewQueueTopics)) return fail("sample-invalid");
  return Object.fromEntries(
    previewQueueTopics.map((topic) => {
      const evidence = queues[topic];
      if (isObject(evidence) && evidence.state === "absent" && hasExactKeys(evidence, ["state"])) {
        return [topic, false];
      }
      if (
        isObject(evidence) &&
        evidence.state === "present" &&
        hasExactKeys(evidence, ["state", "value"]) &&
        isObject(evidence.value) &&
        enqueuerStates.has(evidence.value.enqueuers)
      ) {
        return [topic, evidence.value.enqueuers === "present"];
      }
      return fail("sample-invalid");
    })
  );
};

/** The exact props, and attributes, of one canonical enqueue grant. */
const canonicalGrant = (desired, topic, enqueuer) => ({
  kind: "cloudtasks.queue",
  name: `projects/${project}/locations/${desired.resources.region}/queues/${desired.resources.queues[topic]}`,
  role: enqueuerRole,
  member: `serviceAccount:${desired.resources.service_accounts[enqueuer]}`,
});

const matchesGrant = (value, grant) =>
  isObject(value) &&
  hasExactKeys(value, memberKeys) &&
  memberKeys.every((key) => value[key] === grant[key]);

/** One grant's row: its generation when present, `undefined` when missing. */
const readGrant = async ({ desired, accessToken, request }, { key, logicalId, grant }) => {
  const { bucket } = desired.resources.state;
  const generation = await listGeneration(request, accessToken, bucket, key);
  if (generation === undefined) return undefined;
  const row = await readObject(request, accessToken, bucket, key, generation);
  checkResourceRow(row, { logicalId, resourceType });
  if (!noGrants(row.bindings) || !matchesGrant(row.props, grant) || !matchesGrant(row.attr, grant)) {
    return fail("state-foreign");
  }
  return generation;
};

const readGrants = async (reader, queues) => {
  const { desired, accessToken, request, now } = reader;
  const { state } = desired.resources;
  const expected = expectedGrants(queues);
  const grants = previewQueueTopics.flatMap((topic) =>
    previewQueueEnqueuers[topic].map((enqueuer) => {
      const logicalId = previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], enqueuer);
      return {
        topic,
        enqueuer,
        logicalId,
        key: previewStateKey(desired.environment_id, logicalId),
        grant: canonicalGrant(desired, topic, enqueuer),
      };
    })
  );
  if (new Set(grants.map(({ key }) => key)).size !== grants.length) return fail("contract-invalid");

  await checkLease({ request, accessToken, state, now });
  // Settle every read before judging, so no request outlives the call.
  const settled = await Promise.allSettled(grants.map((grant) => readGrant(reader, grant)));
  if (!settled.every(({ status }) => status === "fulfilled")) return fail("state-unreadable");
  const generations = settled.map(({ value }) => value);
  if (!grants.every(({ topic }, index) => (generations[index] !== undefined) === expected[topic])) {
    return fail("state-drift");
  }

  const after = await Promise.allSettled(
    grants.map(({ key }) => listGeneration(request, accessToken, state.bucket, key))
  );
  if (!after.every(({ status, value }, index) => status === "fulfilled" && value === generations[index])) {
    return fail("state-changing");
  }
  await checkLease({ request, accessToken, state, now });

  const result = Object.fromEntries(previewQueueTopics.map((topic) => [topic, {}]));
  grants.forEach(({ topic, enqueuer }, index) => {
    if (generations[index] !== undefined) result[topic][enqueuer] = generations[index];
  });
  return result;
};

/**
 * Reads the stage rows of the PR's direct queue enqueue grants for a complete
 * `observeQueueGrantTargets` sample. Returns, for every canonical topic, a
 * plain object from each enqueuer whose grant row is present to that row's
 * GCS generation, or `{}` for a missing queue or an empty queue policy.
 * Returns `undefined` on any doubt: an incomplete or unknown sample, a row
 * that is missing, extra, unsettled, adopted or not exactly the canonical
 * grant, a busy lease, or state that moved during the reads. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   queues: Awaited<ReturnType<typeof import("./queue-inventory.mjs").observeQueueGrantTargets>>,
 *   now?: () => number,
 * }} options
 * @returns {Promise<Record<string, Partial<Record<"api" | "worker", string>>> | undefined>}
 */
export const readQueueGrantState = async (options) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    return await readGrants(reader, options.queues);
  } catch {
    return undefined;
  }
};
