// Retirement journal of one PR's on-demand Workspace preview.
//
// After the environment's last queue is removed, a protected controller
// retires each remaining delivery step, then the image repository. Before a
// step acts it records an intent; after it acts, a completion. Each step and
// phase keeps at most one record at
// `retirementKey(environmentId, stepId, phase)` in the per-PR state bucket.
// It is written once with `ifGenerationMatch=0`, never replaced and never
// replayed: an ambiguous upload stays refused, and a later read finds whatever
// the bucket kept.
//
// The caller verifies all evidence, the actual authority and the relations
// between records; this module checks only their form and binds each record
// to the canonical desired environment, its PR, its head, the step and the
// phase. A record is accepted only as the sole original generation of its
// key, with no replaced or soft-deleted generation, pinned across metadata,
// content and listing, and only as exactly its canonical bytes. No provider
// message, body or credential leaves this module.
import { buildRecordScope } from "./build-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { createRetirementRecord, readRetirementHistory } from "./record-storage-write.mjs";
import {
  canonicalRetirement,
  decodeRetirement,
  maxRetirementBytes,
  retirementKey,
} from "./retirement-record.mjs";

export { retirementKey };

/**
 * The record's bucket, key and binding, only for a canonical desired
 * environment, a known step and a known phase.
 */
const retirementScope = ({ desired, stepId, phase }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  let key;
  try {
    key = retirementKey(scope.environmentId, stepId, phase);
  } catch {
    return undefined;
  }
  return {
    bucket: scope.bucket,
    key,
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha: scope.canonical.version.head_sha,
    stepId,
    phase,
  };
};

const journal = immutableJournal({
  scopeOf: retirementScope,
  canonicalize: canonicalRetirement,
  decode: decodeRetirement,
  limit: maxRetirementBytes,
  create: createRetirementRecord,
  readHistory: readRetirementHistory,
});

/**
 * Records one step's intent or completion as the first and only generation
 * of its key, asking `authorize` once just before the upload. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown, stepId: unknown,
 *   phase: unknown, entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeRetirementRecord = (input) => journal.write(input);

/**
 * Reads one step's record of one phase. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical record of this
 * environment, PR, head, step and phase, stored as the sole original
 * generation of its key; to `undefined` on any doubt, including a missing
 * record. Never writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown, stepId: unknown, phase: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readRetirementRecord = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of one step's
 * record of one phase. Resolves to `false` on any doubt; never writes and
 * never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown, stepId: unknown, phase: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedRetirementRecord = (input) => journal.unused(input);
