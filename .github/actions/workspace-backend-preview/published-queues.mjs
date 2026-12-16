// Read-only inventory of one PR's published Cloud Tasks queues.
//
// A serving preview publishes to every canonical queue: the stage records
// each queue, the queue policy grants enqueue to exactly the topic's
// producers, and the stage records one direct grant row per producer and no
// other. `readPublishedQueues` pins that evidence for a later comparison:
// the state generation of every queue row and enqueue grant row, and the
// canonical etag of every queue policy.
//
// It samples the queues with `observeQueueGrantTargets`, reads the grant
// rows for that sample with `readQueueGrantState`, and samples the queues
// again. Both samples must agree on every queue row generation, policy etag
// and enqueuer state. Pending tasks are allowed and never part of the
// result: a serving preview keeps its queue depth. It only reads, never
// throws, and returns `undefined` on any doubt.
import { isDeepStrictEqual } from "node:util";
import {
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { observeQueueGrantTargets } from "./queue-inventory.mjs";
import { readQueueGrantState } from "./queue-grant-state.mjs";
import { previewStageReader } from "./preview-state.mjs";

const presentKeys = ["pending", "enqueuers", "policy_etag", "state_generation"];

/**
 * The published facts of a complete sample, without queue depth: for every
 * canonical topic, its policy etag and queue row generation. Undefined
 * unless every queue is present, owned and grants its enqueuers.
 */
const publishedTargets = (queues, requireEmpty) => {
  if (!isObject(queues) || !hasExactKeys(queues, previewQueueTopics)) return undefined;
  const targets = {};
  for (const topic of previewQueueTopics) {
    const evidence = queues[topic];
    if (
      !isObject(evidence) ||
      evidence.state !== "present" ||
      !hasExactKeys(evidence, ["state", "value"]) ||
      !isObject(evidence.value) ||
      !hasExactKeys(evidence.value, presentKeys) ||
      typeof evidence.value.pending !== "boolean" ||
      (requireEmpty && evidence.value.pending) ||
      evidence.value.enqueuers !== "present" ||
      typeof evidence.value.policy_etag !== "string" ||
      typeof evidence.value.state_generation !== "string"
    ) {
      return undefined;
    }
    const { policy_etag: policyEtag, state_generation: generation } = evidence.value;
    targets[topic] = { policyEtag, generation };
  }
  return targets;
};

/** The topic's grant rows name exactly its producers, each with a generation. */
const exactProducers = (grants, topic) => {
  const producers = previewQueueEnqueuers[topic];
  const rows = grants?.[topic];
  return isObject(rows) && hasExactKeys(rows, producers) &&
    producers.every((enqueuer) => typeof rows[enqueuer] === "string");
};

const readPublished = async (reader, requireEmpty) => {
  const { desired, accessToken, request, now } = reader;
  const observe = () => observeQueueGrantTargets({ desired, accessToken, request, now });
  const sample = await observe();
  const targets = publishedTargets(sample, requireEmpty);
  if (!targets) return undefined;
  const grants = await readQueueGrantState({ desired, accessToken, request, now, queues: sample });
  if (!grants || !previewQueueTopics.every((topic) => exactProducers(grants, topic))) return undefined;
  // Grant rows were confirmed stable within their read. The queue rows and
  // policies must still be the ones that read was made for.
  if (!isDeepStrictEqual(targets, publishedTargets(await observe(), requireEmpty))) return undefined;

  const generations = {};
  const queuePolicies = {};
  for (const topic of previewQueueTopics) {
    const logicalId = previewQueueLogicalIds[topic];
    generations[logicalId] = targets[topic].generation;
    for (const enqueuer of previewQueueEnqueuers[topic]) {
      generations[previewQueueEnqueuerLogicalId(logicalId, enqueuer)] = grants[topic][enqueuer];
    }
    queuePolicies[topic] = targets[topic].policyEtag;
  }
  return { generations, queuePolicies };
};

/**
 * Reads the PR's published queues. Returns `{ generations, queuePolicies }`:
 * `generations` maps every canonical queue logical ID and every producer's
 * enqueue grant logical ID to its state row's GCS generation, and
 * `queuePolicies` maps every canonical topic to its queue policy's canonical
 * etag. Returns `undefined` on any doubt: an absent, foreign, unsettled or
 * unpublished queue, an extra, missing or foreign grant row, a busy lease, or
 * a queue row or policy that moved during the reads. Pending tasks are
 * neither refused nor reported. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<{ generations: Record<string, string>, queuePolicies: Record<string, string> } | undefined>}
 */
const verifiedQueues = async (options, requireEmpty) => {
  try {
    const reader = previewStageReader(options ?? {});
    if (!reader) return undefined;
    return await readPublished(reader, requireEmpty);
  } catch {
    return undefined;
  }
};


// Reuse must tolerate normal traffic. Activation must see no tasks across
// both complete queue reads, even if a task appeared during grant checks.
export const readPublishedQueues = (options) => verifiedQueues(options, false);
export const readNewlyPublishedQueues = (options) => verifiedQueues(options, true);
