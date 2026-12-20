// Runtime binding journal of one PR's on-demand Workspace preview.
//
// Before a protected controller binds the runtime of a PR's preview at one
// head, it records the intent; after binding it records the confirmation,
// bound to that intent's generation and digest. Each phase of each head of an
// environment keeps at most one record at
// `deploymentBindingKey(environmentId, headSha, phase)` in the per-PR state
// bucket. It is written once with `ifGenerationMatch=0`, never replaced and
// never replayed: an ambiguous upload stays refused, and a later read finds
// whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the head and the phase alone; no caller supplies a key,
// target, ref or URL, and neither phase nor any other record stands in for a
// phase. A Dependabot branch never has a binding record. The caller verifies
// the authority, the approval, build, image, writer and secrets the record
// names, links a confirmation to its intent and checks the runtime; this
// module checks only the form and binds the record to the environment, its
// PR, its live branch, the head and the phase. A record is accepted only as
// the sole original generation of its key, with no replaced or soft-deleted
// generation, pinned across metadata, content and listing, only as exactly
// its canonical bytes, and only when the bucket created it no earlier than
// its observation. No provider message, body or credential leaves this
// module.
import { buildRecordScope } from "./build-record.mjs";
import {
  canonicalDeploymentBinding,
  decodeDeploymentBinding,
  deploymentBindingKey,
  deploymentBindingSchema,
  isDeploymentBindingPhase,
  maxDeploymentBindingBytes,
} from "./deployment-binding-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { createDeploymentBindingRecord, readDeploymentBindingHistory } from "./record-storage-write.mjs";

export { deploymentBindingKey, deploymentBindingSchema };

/**
 * The record's bucket, key and binding, only for a canonical desired
 * environment on a branch that can request a preview and exactly a phase.
 */
const bindingScope = ({ desired, phase }) => {
  if (!isDeploymentBindingPhase(phase)) return undefined;
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  const headRef = scope.canonical.branch.head_ref;
  if (!requestableRef(headRef)) return undefined;
  return {
    bucket: scope.bucket,
    key: deploymentBindingKey(scope.environmentId, headSha, phase),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef,
    phase,
  };
};

const journal = immutableJournal({
  scopeOf: bindingScope,
  canonicalize: canonicalDeploymentBinding,
  decode: decodeDeploymentBinding,
  limit: maxDeploymentBindingBytes,
  create: createDeploymentBindingRecord,
  readHistory: readDeploymentBindingHistory,
});

/**
 * Records `phase` of the runtime binding at the head `desired` names as the
 * first and only generation of its key, asking `authorize` once just before
 * the upload; only a literal `true` authorizes. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation, and the bucket created them no earlier
 * than `observed_at`. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, phase: unknown, accessToken: unknown,
 *   request: unknown, entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDeploymentBinding = (input) => journal.write(input);

/**
 * Reads `phase` of the runtime binding at the head `desired` names. Resolves
 * to `{ generation, createdAt, entry }` only for the canonical record of this
 * environment, PR, branch, head and phase, stored as the sole original
 * generation of its key no earlier than its observation; to `undefined` on
 * any doubt, including a missing record. Never writes and never throws.
 * @param {{ desired: unknown, phase: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readDeploymentBinding = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of `phase` of the
 * runtime binding at the head `desired` names. Resolves to `false` on any
 * doubt; never writes and never throws.
 * @param {{ desired: unknown, phase: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedDeploymentBinding = (input) => journal.unused(input);
