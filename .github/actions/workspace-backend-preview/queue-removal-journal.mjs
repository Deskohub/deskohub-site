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
import { buildRecordScope } from "./build-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import {
  canonicalQueueRemoval,
  decodeQueueRemoval,
  maxQueueRemovalBytes,
  queueRemovalKey,
} from "./queue-removal-record.mjs";
import { createQueueRemovalRecord, readQueueRemovalHistory } from "./record-storage-write.mjs";

export { queueRemovalKey };

/** The intent's bucket, key and binding, only for a canonical desired environment and a known topic. */
const queueRemovalScope = ({ desired, topic }) => {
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

const journal = immutableJournal({
  scopeOf: queueRemovalScope,
  canonicalize: canonicalQueueRemoval,
  decode: decodeQueueRemoval,
  limit: maxQueueRemovalBytes,
  create: createQueueRemovalRecord,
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
export const writeQueueRemoval = (input) => journal.write(input);

/**
 * Reads one queue's removal intent. Resolves to `{ generation, createdAt, entry }`
 * only for the canonical intent of this environment, PR, head and topic,
 * stored as the sole original generation of its key; to `undefined` on any
 * doubt, including a missing intent. Never writes and never throws.
 * @param {{ desired: unknown, topic: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readQueueRemoval = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of one queue's
 * removal intent. Resolves to `false` on any doubt; never writes and never
 * throws.
 * @param {{ desired: unknown, topic: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedQueueRemoval = (input) => journal.unused(input);
