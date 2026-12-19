// Deployment request journal of one PR's on-demand Workspace preview.
//
// Before a protected controller acts on a request to deploy a PR's preview at
// one exact head, it records the intent: the PR, environment, head and branch,
// the approval ledger generation it read and the digest of the inventory it
// observed. Each requested head of an environment keeps at most one request at
// `deploymentRequestKey(environmentId, headSha)` in the per-PR state bucket.
// It is written once with `ifGenerationMatch=0`, never replaced and never
// replayed: an ambiguous upload stays refused, and a later read finds whatever
// the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the requested head alone; no caller supplies a key, target,
// ref or URL, and no preview change, rollout progress or other record stands
// in for it. A Dependabot branch never has a request. The caller verifies the
// authority, the approval ledger and the inventory; this module checks only
// the form and binds the request to the environment, its PR, its live branch
// and the requested head. A request is accepted only as the sole original
// generation of its key, with no replaced or soft-deleted generation, pinned
// across metadata, content and listing, and only as exactly its canonical
// bytes. No provider message, body or credential leaves this module.
import { buildRecordScope } from "./build-record.mjs";
import {
  canonicalDeploymentRequest,
  decodeDeploymentRequest,
  deploymentRequestKey,
  deploymentRequestSchema,
  maxDeploymentRequestBytes,
} from "./deployment-request-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { createDeploymentRequestRecord, readDeploymentRequestHistory } from "./record-storage-write.mjs";

export { deploymentRequestKey, deploymentRequestSchema };

/** The request's bucket, key and binding, only for a canonical desired environment on a requestable branch. */
const requestScope = ({ desired }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  const headRef = scope.canonical.branch.head_ref;
  if (!requestableRef(headRef)) return undefined;
  return {
    bucket: scope.bucket,
    key: deploymentRequestKey(scope.environmentId, headSha),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef,
  };
};

const journal = immutableJournal({
  scopeOf: requestScope,
  canonicalize: canonicalDeploymentRequest,
  decode: decodeDeploymentRequest,
  limit: maxDeploymentRequestBytes,
  create: createDeploymentRequestRecord,
  readHistory: readDeploymentRequestHistory,
});

/**
 * Records the request for the head `desired` names as the first and only
 * generation of its key, asking `authorize` once just before the upload; only
 * a literal `true` authorizes. Resolves to `{ state: "created", generation }`
 * only after the stored bytes read back exactly, pinned to that generation.
 * Reasons: `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown,
 *   entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDeploymentRequest = (input) => journal.write(input);

/**
 * Reads the request for the head `desired` names. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical request of this
 * environment, PR, branch and head, stored as the sole original generation of
 * its key; to `undefined` on any doubt, including a missing request. Never
 * writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readDeploymentRequest = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the request for
 * the head `desired` names. Resolves to `false` on any doubt; never writes and
 * never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedDeploymentRequest = (input) => journal.unused(input);
