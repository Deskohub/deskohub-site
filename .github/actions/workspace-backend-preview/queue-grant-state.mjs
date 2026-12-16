// Read-only Alchemy state of one PR's direct queue enqueue grants.
//
// `readQueueGrantState` ties a complete `observeQueueGrantTargets` sample to
// the per-PR stage's `GCP.IAM.Member` rows for each topic's enqueuers. Per
// topic it returns the canonical enqueuers (`api`, `worker`) whose grant rows
// are present, each mapped to the stable GCS generation of its row, or `{}`
// when the queue is absent or its enqueuers hold no grant. It never reports a
// partial topic: a queue with grants needs a row for every enqueuer, and a
// missing queue or empty policy needs every enqueuer's row to be missing.
// A runtime outside the topic's producer set must have no row in any phase.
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
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewSandboxProject as project,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { listGeneration, previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { readMemberRow } from "./iam-member-state.mjs";

const enqueuerRole = "roles/cloudtasks.enqueuer";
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

// Inspect only the generation for a key that must be absent. readStableRows
// lists it again with the other keys before releasing the observation.
const readGrant = async (reader, row) => {
  if (row.required) return readMemberRow(reader, row);
  const { desired, request, accessToken } = reader;
  const generation = await listGeneration(request, accessToken, desired.resources.state.bucket, row.key);
  if (generation !== undefined) return fail("state-foreign");
  return { key: row.key, identity: undefined };
};

const readGrants = async (reader, queues) => {
  const { desired } = reader;
  const expected = expectedGrants(queues);
  const runtimes = Object.keys(previewQueueInvokerGrantLogicalIds.actAs);
  const grants = previewQueueTopics.flatMap((topic) =>
    runtimes.map((enqueuer) => {
      const logicalId = previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], enqueuer);
      return {
        topic,
        enqueuer,
        logicalId,
        key: previewStateKey(desired.environment_id, logicalId),
        required: expected[topic] && previewQueueEnqueuers[topic].includes(enqueuer),
        grant: canonicalGrant(desired, topic, enqueuer),
      };
    })
  );
  if (new Set(grants.map(({ key }) => key)).size !== grants.length) return fail("contract-invalid");

  const identities = await readStableRows(
    reader, grants,
    (row) => readGrant(reader, row),
    (values) => grants.every(({ required }, index) => (values[index] !== undefined) === required)
  );
  if (!identities) return undefined;

  const result = Object.fromEntries(previewQueueTopics.map((topic) => [topic, {}]));
  grants.forEach(({ topic, enqueuer }, index) => {
    if (identities[index]) result[topic][enqueuer] = identities[index].generation;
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
