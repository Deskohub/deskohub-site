// E2E status intent journal of one PR's on-demand Workspace preview.
//
// Before a protected controller POSTs the `Workspace E2E` commit status at a
// live preview's head SHA, it records the intent: the PR, environment, branch
// and head, the deployment and runtime generation of the coverage target, the
// requested and decided flows, the verdict kind, and the digests of the run
// history, publication, outcome evidence and pre-POST commit status history it
// observed. Each environment at a head keeps at most one intent per pre-POST
// status history at `previewStatusKey(environmentId, headSha, beforeDigest)`
// in the per-PR state bucket. The key names no run, attempt, flow, approval or
// runtime generation, so two controllers that observed the same status history
// never both POST, even when an earlier POST reply was lost before GitHub's
// status history showed the accepted row. It is written once with
// `ifGenerationMatch=0`, never replaced and never replayed: an ambiguous
// upload stays refused, and a later read finds whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the live head, the five-string coverage target of its live
// deployment and the observed pre-POST status history digest alone; no caller
// supplies a key, workflow, ref, body or URL, and no dispatch intent or other
// record stands in for it. A Dependabot branch never has an intent. The caller
// decides whether to publish and verifies the authority, the approval ledger,
// the run history, the publication, the outcome evidence and the commit status
// history; this module checks only the form and binds the intent to the
// environment, its PR, its live branch, head, deployment and runtime
// generation, and the pre-POST status history. An intent is accepted only as
// the sole original generation of its key, with no replaced or soft-deleted
// generation, pinned across metadata, content and listing, and only as exactly
// its canonical bytes. No provider message, body or credential leaves this
// module.
import { buildRecordScope } from "./build-record.mjs";
import { hexDigestPattern, immutableJournal } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { copyCoverageTarget } from "./preview-flow-coverage.mjs";
import {
  canonicalPreviewStatus,
  decodePreviewStatus,
  maxPreviewStatusBytes,
  previewStatusKey,
  previewStatusSchema,
} from "./preview-status-record.mjs";
import { createPreviewStatusRecord, readPreviewStatusHistory } from "./record-storage-write.mjs";

export { previewStatusKey, previewStatusSchema };

/**
 * The intent's bucket, key and binding, only for a canonical desired
 * environment on a requestable branch, a coverage target of exactly that
 * environment, PR and head, and a lowercase hex pre-POST status history digest.
 */
const statusScope = ({ desired, target, beforeDigest }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  const headRef = scope.canonical.branch.head_ref;
  if (!requestableRef(headRef)) return undefined;
  const coverage = copyCoverageTarget(target);
  if (
    !coverage ||
    coverage.environment_id !== scope.environmentId ||
    coverage.pr_number !== scope.prNumber ||
    coverage.head_sha !== headSha ||
    typeof beforeDigest !== "string" ||
    !hexDigestPattern.test(beforeDigest)
  ) {
    return undefined;
  }
  return {
    bucket: scope.bucket,
    key: previewStatusKey(scope.environmentId, headSha, beforeDigest),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef,
    deploymentId: coverage.deployment_id,
    generation: coverage.generation,
    beforeDigest,
  };
};

const journal = immutableJournal({
  scopeOf: statusScope,
  canonicalize: canonicalPreviewStatus,
  decode: decodePreviewStatus,
  limit: maxPreviewStatusBytes,
  create: createPreviewStatusRecord,
  readHistory: readPreviewStatusHistory,
});

/**
 * Records the intent to POST the `Workspace E2E` commit status for `target`
 * after observing `beforeDigest`, as the first and only generation of its key,
 * asking `authorize` once just before the upload; only a literal `true`
 * authorizes. Resolves to `{ state: "created", generation }` only after the
 * stored bytes read back exactly, pinned to that generation. Reasons:
 * `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown, entry: unknown,
 *   authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writePreviewStatusIntent = (input) => journal.write(input);

/**
 * Reads the status intent for `target` and `beforeDigest`. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical intent of this
 * environment, PR, branch, head, deployment, runtime generation and pre-POST
 * status history, stored as the sole original generation of its key; to
 * `undefined` on any doubt, including a missing intent. Never writes and never
 * throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readPreviewStatusIntent = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the status intent
 * for `target` and `beforeDigest`. Resolves to `false` on any doubt; never
 * writes and never throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedPreviewStatusIntent = (input) => journal.unused(input);
