// Deployment confirmation journal of one PR's on-demand Workspace preview.
//
// After a protected controller acts on a deployment request and observes the
// deployment it created for the requested head, it records the confirmation:
// the PR, environment, head and branch, the storage generation and digest of
// the request it acted on, the deployment ID and when the deployment was
// created and observed. Each requested head of an environment keeps at most
// one confirmation at `deploymentConfirmationKey(environmentId, headSha)` in
// the per-PR state bucket. It is written once with `ifGenerationMatch=0`,
// never replaced and never replayed: an ambiguous upload stays refused, and a
// later read finds whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the requested head alone; no caller supplies a key, target,
// ref or URL, and no deployment request or other record stands in for it. A
// Dependabot branch never has a confirmation. The caller verifies the
// authority, the request the confirmation names and the deployment; this
// module checks only the form and binds the confirmation to the environment,
// its PR, its live branch and the requested head. A confirmation is accepted
// only as the sole original generation of its key, with no replaced or
// soft-deleted generation, pinned across metadata, content and listing, only
// as exactly its canonical bytes, and only when the bucket created it no
// earlier than its observation. No provider message, body or credential
// leaves this module.
import { deploymentConfirmations } from "./deployment-record-scope.mjs";
import {
  canonicalDeploymentConfirmation,
  decodeDeploymentConfirmation,
  deploymentConfirmationKey,
  deploymentConfirmationSchema,
  maxDeploymentConfirmationBytes,
} from "./deployment-confirmation-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { createDeploymentConfirmationRecord, readDeploymentConfirmationHistory } from "./record-storage-write.mjs";

export { deploymentConfirmationKey, deploymentConfirmationSchema };

const journal = immutableJournal({
  scopeOf: deploymentConfirmations.scopeOf,
  canonicalize: canonicalDeploymentConfirmation,
  decode: decodeDeploymentConfirmation,
  limit: maxDeploymentConfirmationBytes,
  create: createDeploymentConfirmationRecord,
  readHistory: readDeploymentConfirmationHistory,
});

/**
 * Records the confirmation for the head `desired` names as the first and only
 * generation of its key, asking `authorize` once just before the upload; only
 * a literal `true` authorizes. Resolves to `{ state: "created", generation }`
 * only after the stored bytes read back exactly, pinned to that generation,
 * and the bucket created them no earlier than `observed_at`. Reasons:
 * `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown,
 *   entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDeploymentConfirmation = (input) => journal.write(input);

/**
 * Reads the confirmation for the head `desired` names. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical confirmation of
 * this environment, PR, branch and head, stored as the sole original
 * generation of its key no earlier than its observation; to `undefined` on
 * any doubt, including a missing confirmation. Never writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readDeploymentConfirmation = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the confirmation
 * for the head `desired` names. Resolves to `false` on any doubt; never
 * writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedDeploymentConfirmation = (input) => journal.unused(input);
