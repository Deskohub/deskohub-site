// Queue removal journal of one PR's on-demand Workspace preview.
//
// Before a protected controller removes one of the environment's queues, it
// records its intent: which drain, lease row and marker it acted on, and the
// queue's digests before and after closure. Each queue keeps at most one
// intent at `queueRemovalKey(environmentId, topic)` in the per-PR state
// bucket. It is written once with `ifGenerationMatch=0`, never replaced and
// never replayed: an ambiguous upload stays refused, and a later read finds
// whatever the bucket kept.
//
// The caller verifies all evidence and the relations between entries; this
// module checks only their form and binds the intent to the canonical desired
// environment, its PR, its head and the queue topic. An intent is accepted
// only as the sole original generation of its key, with no replaced or
// soft-deleted generation, pinned across metadata, content and listing, and
// only as exactly its canonical bytes. No provider message, body or credential
// leaves this module.
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { buildRecordScope, checkRecordBucket } from "./build-record.mjs";
import { confirmsUpload, createdNoEarlier, readSoleGeneration } from "./immutable-record.mjs";
import { isObject, refuse } from "./inventory-evidence.mjs";
import {
  canonicalQueueRemoval,
  decodeQueueRemoval,
  maxQueueRemovalBytes,
  queueRemovalBytes,
  queueRemovalKey,
} from "./queue-removal-record.mjs";
import { createQueueRemovalRecord, readQueueRemovalHistory, validRecordSource } from "./record-storage-write.mjs";

export { queueRemovalKey };

/** The intent's bucket, key and binding, only for a canonical desired environment and a known topic. */
const queueRemovalScope = (desired, topic) => {
  if (typeof topic !== "string" || !previewQueueTopics.includes(topic)) return undefined;
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  return {
    bucket: scope.bucket,
    key: queueRemovalKey(scope.environmentId, topic),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha: scope.canonical.version.head_sha,
    topic,
  };
};

/** The intent's raw bytes as the sole original generation of its key. */
const readSole = (scope, accessToken, request) =>
  readSoleGeneration({
    bucket: scope.bucket,
    key: scope.key,
    limit: maxQueueRemovalBytes,
    accessToken,
    request,
    readHistory: readQueueRemovalHistory,
  });

/**
 * Records one queue's removal intent as the first and only generation of its
 * key, asking `authorize` once just before the upload. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, topic: unknown, accessToken: unknown,
 *   request: unknown, entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeQueueRemoval = async (input) => {
  let scope;
  let bytes;
  let observedAt;
  let source;
  try {
    // Copy everything before the first await.
    const { desired, topic, accessToken, request, entry, authorize } = isObject(input) ? input : {};
    scope = queueRemovalScope(desired, topic);
    const record = scope && canonicalQueueRemoval(entry, scope);
    if (!record || !validRecordSource({ accessToken, request }) || typeof authorize !== "function") {
      return refuse("invalid-input");
    }
    bytes = queueRemovalBytes(record);
    source = { accessToken, request, authorize };
    observedAt = record.observed_at;
  } catch {
    return refuse("invalid-input");
  }

  const written = await createQueueRemovalRecord({ key: scope.key, ...source, bytes });
  if (written.state !== "created") return refuse(written.reason);
  try {
    const read = await readSole(scope, source.accessToken, source.request);
    if (confirmsUpload(read, written.generation, bytes, observedAt)) {
      return { state: "created", generation: written.generation };
    }
  } catch {
    // Unconfirmed below.
  }
  return refuse("write-unconfirmed");
};

/**
 * Reads one queue's removal intent. Resolves to `{ generation, createdAt, entry }`
 * only for the canonical intent of this environment, PR, head and topic,
 * stored as the sole original generation of its key; to `undefined` on any
 * doubt, including a missing intent. Never writes and never throws.
 * @param {{ desired: unknown, topic: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readQueueRemoval = async (input) => {
  try {
    const { desired, topic, accessToken, request } = isObject(input) ? input : {};
    const scope = queueRemovalScope(desired, topic);
    if (!scope || !validRecordSource({ accessToken, request })) return undefined;
    const read = await readSole(scope, accessToken, request);
    if (!read) return undefined;
    const entry = decodeQueueRemoval(read.bytes, scope);
    if (!entry || !createdNoEarlier(read.createdAt, entry.observed_at)) return undefined;
    return { generation: read.generation, createdAt: read.createdAt, entry };
  } catch {
    return undefined;
  }
};

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of one queue's
 * removal intent. Resolves to `false` on any doubt; never writes and never
 * throws.
 * @param {{ desired: unknown, topic: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedQueueRemoval = async (input) => {
  try {
    const { desired, topic, accessToken, request } = isObject(input) ? input : {};
    const scope = queueRemovalScope(desired, topic);
    if (!scope || !validRecordSource({ accessToken, request })) return false;
    await checkRecordBucket(request, accessToken, scope.bucket);
    const { stored, softDeleted } = await readQueueRemovalHistory({ key: scope.key, accessToken, request });
    return stored.length === 0 && softDeleted.length === 0;
  } catch {
    return false;
  }
};
