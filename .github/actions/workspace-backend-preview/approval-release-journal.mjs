// Approval release journal of one closed PR's on-demand Workspace preview.
//
// Just before a protected controller removes the PR's row from the shared
// approval ledger, it preserves that exact nonsecret approval and the digest
// of its cleanup proof at `approvalReleaseKey(environmentId)`. If the
// conditional ledger write then answers ambiguously, a later operator reads
// this release to verify the outcome instead of replaying the write. The
// release is written once with `ifGenerationMatch=0`, never replaced and never
// replayed: an ambiguous upload stays refused, and a later read finds whatever
// the bucket kept. A release concludes nothing about cleanup; only a later
// independent operation with fresh authority and a fresh read of every
// provider can.
//
// The environment, key and bucket derive from this repository and the PR
// number alone; no caller supplies a key, target, ref or URL. The caller
// verifies all evidence, the actual authority and the relations to the
// ledger, workflow and cleanup proof; this module checks only the form and
// binds the release to the environment, its PR and the approved head. A
// release is accepted only as the sole original generation of its key, with
// no replaced or soft-deleted generation, pinned across metadata, content and
// listing, and only as exactly its canonical bytes. This module never reads,
// creates or changes the approval ledger, and no provider message, body or
// credential leaves it.
import {
  previewEnvironmentId,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  approvalReleaseKey,
  canonicalApprovalRelease,
  decodeApprovalRelease,
  maxApprovalReleaseBytes,
} from "./approval-release-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { createApprovalReleaseRecord, readApprovalReleaseHistory } from "./record-storage-write.mjs";
import { prNumberPattern, repositoryId, shaPattern } from "./target.mjs";

export { approvalReleaseKey };

/** The release's bucket, key and binding, only for a PR number string and a full head SHA. */
const releaseScope = ({ prNumber, headSha }) => {
  if (typeof prNumber !== "string" || !prNumberPattern.test(prNumber)) return undefined;
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) return undefined;
  const environmentId = previewEnvironmentId({ repositoryId, prNumber });
  return {
    bucket: previewEnvironmentState.bucket,
    key: approvalReleaseKey(environmentId),
    repositoryId: String(repositoryId),
    prNumber,
    environmentId,
    headSha,
  };
};

const journal = immutableJournal({
  scopeOf: releaseScope,
  canonicalize: canonicalApprovalRelease,
  decode: decodeApprovalRelease,
  limit: maxApprovalReleaseBytes,
  create: createApprovalReleaseRecord,
  readHistory: readApprovalReleaseHistory,
});

/**
 * Preserves the PR's approval release as the first and only generation of its
 * key, asking `authorize` once just before the upload; only a literal `true`
 * authorizes. Resolves to `{ state: "created", generation }` only after the
 * stored bytes read back exactly, pinned to that generation. Reasons:
 * `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never retries and never throws.
 * @param {{ prNumber: unknown, headSha: unknown, accessToken: unknown, request: unknown,
 *   entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeApprovalRelease = (input) => journal.write(input);

/**
 * Reads the PR's approval release. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical release of this
 * environment, PR and head, stored as the sole original generation of its
 * key; to `undefined` on any doubt, including a missing release. Never writes
 * and never throws.
 * @param {{ prNumber: unknown, headSha: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readApprovalRelease = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the PR's approval
 * release. Resolves to `false` on any doubt; never writes and never throws.
 * @param {{ prNumber: unknown, headSha: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedApprovalRelease = (input) => journal.unused(input);
