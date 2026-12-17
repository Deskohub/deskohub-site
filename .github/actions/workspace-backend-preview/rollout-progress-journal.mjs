// Rollout progress journal of one PR's on-demand Workspace preview.
//
// While a protected controller rolls a PR's preview forward to an incoming
// head, it records each completed step: the change it belongs to, the
// generation the step replaced and the digests before and after it. Each step
// of each incoming head of an environment keeps at most one record at
// `rolloutProgressKey(environmentId, headSha, step)` in the per-PR state
// bucket. It is written once with `ifGenerationMatch=0`, never replaced and
// never replayed: an ambiguous upload stays refused, and a later read finds
// whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the incoming head and the step alone; no caller supplies a
// key, target, ref or URL. The caller verifies all evidence, the authority,
// the permissions, the effective identities and the links to the change; this
// module checks only the form and binds the record to the environment, its
// PR, the incoming head and the step. A record is accepted only as the sole
// original generation of its key, with no replaced or soft-deleted
// generation, pinned across metadata, content and listing, and only as
// exactly its canonical bytes. No provider message, body or credential leaves
// this module.
import { buildRecordScope } from "./build-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { createRolloutProgressRecord, readRolloutProgressHistory } from "./record-storage-write.mjs";
import {
  canonicalRolloutProgress,
  decodeRolloutProgress,
  isRolloutProgressStep,
  maxRolloutProgressBytes,
  rolloutProgressKey,
  rolloutProgressSchema,
  rolloutProgressSteps,
} from "./rollout-progress-record.mjs";

export { rolloutProgressKey, rolloutProgressSchema, rolloutProgressSteps };

/** The record's bucket, key and binding, only for a canonical desired environment and a rollout step. */
const progressScope = ({ desired, step }) => {
  if (!isRolloutProgressStep(step)) return undefined;
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  return {
    bucket: scope.bucket,
    key: rolloutProgressKey(scope.environmentId, headSha, step),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    step,
  };
};

const journal = immutableJournal({
  scopeOf: progressScope,
  canonicalize: canonicalRolloutProgress,
  decode: decodeRolloutProgress,
  limit: maxRolloutProgressBytes,
  create: createRolloutProgressRecord,
  readHistory: readRolloutProgressHistory,
});

/**
 * Records `step` of the rollout to the incoming head `desired` names as the
 * first and only generation of its key, asking `authorize` once just before
 * the upload; only a literal `true` authorizes. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, step: unknown, accessToken: unknown,
 *   request: unknown, entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeRolloutProgress = (input) => journal.write(input);

/**
 * Reads `step` of the rollout to the incoming head `desired` names. Resolves
 * to `{ generation, createdAt, entry }` only for the canonical record of this
 * environment, PR, incoming head and step, stored as the sole original
 * generation of its key; to `undefined` on any doubt, including a missing
 * record. Never writes and never throws.
 * @param {{ desired: unknown, step: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readRolloutProgress = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of `step` of the
 * rollout to the incoming head `desired` names. Resolves to `false` on any
 * doubt; never writes and never throws.
 * @param {{ desired: unknown, step: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedRolloutProgress = (input) => journal.unused(input);
