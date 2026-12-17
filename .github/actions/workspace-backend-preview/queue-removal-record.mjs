// The storage boundary and the controller use the same canonical queue
// removal intent. The key identifies a PR's queue. The controller also pins
// its approved head.
import {
  environmentIdPattern,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
// Without fractional seconds this is a whole-second UTC instant, as GitHub reports.
import { isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalBytes, canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { shaPattern } from "./target.mjs";

// An intent is written once and never replaced; only
// `createQueueRemovalRecord` may store one. The field order is the canonical
// byte order.
export const queueRemovalSchema = "workspace-preview-queue-removal/v1";
const queueRemovalFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "topic",
  "drain_generation",
  "previous_generation",
  "row_generation",
  "marker_generation",
  "marker_digest",
  "before_digest",
  "after_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "closed_at",
  "observed_at",
]);
export const maxQueueRemovalBytes = 4 * 1024;
const queueRemovalPrefix = "preview-queue-removals/v1/";

const isQueueTopic = (topic) => typeof topic === "string" && previewQueueTopics.includes(topic);

/**
 * The object that holds one queue's removal intent in one environment,
 * outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} topic a canonical preview queue topic
 */
export const queueRemovalKey = (environmentId, topic) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (!isQueueTopic(topic)) throw new TypeError("Invalid queue topic.");
  return `${queueRemovalPrefix}${environmentId}/${topic}.json`;
};

/** The environment ID and topic of exactly a queue removal key, else `undefined`. */
export const parseQueueRemovalKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(queueRemovalPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, topic, ...rest] = key.slice(queueRemovalPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !isQueueTopic(topic)) return undefined;
  return queueRemovalKey(environmentId, topic) === key ? { environmentId, topic } : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   topic: string, headSha?: string }} scope
 */
export const canonicalQueueRemoval = (entry, scope) => {
  const copy = canonicalFields(entry, queueRemovalFields);
  if (!copy) return undefined;
  const valid =
    copy.schema === queueRemovalSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && (scope.headSha === undefined || copy.head_sha === scope.headSha) &&
    isQueueTopic(copy.topic) && copy.topic === scope.topic &&
    decimalPattern.test(copy.drain_generation) &&
    decimalPattern.test(copy.previous_generation) &&
    decimalPattern.test(copy.row_generation) &&
    decimalPattern.test(copy.marker_generation) &&
    copy.marker_generation !== copy.row_generation &&
    hexDigestPattern.test(copy.marker_digest) &&
    hexDigestPattern.test(copy.before_digest) &&
    hexDigestPattern.test(copy.after_digest) &&
    copy.before_digest !== copy.after_digest &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isUtcTimestamp(copy.closed_at) &&
    isIsoInstant(copy.observed_at) &&
    Date.parse(copy.observed_at) >= Date.parse(copy.closed_at);
  return valid ? copy : undefined;
};

export const queueRemovalBytes = canonicalBytes;

export const decodeQueueRemoval = (bytes, scope) =>
  decodeCanonical(bytes, maxQueueRemovalBytes, (entry) => canonicalQueueRemoval(entry, scope));
