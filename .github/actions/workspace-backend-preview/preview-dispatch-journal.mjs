// E2E dispatch journal of one PR's on-demand Workspace preview.
//
// Before a protected controller dispatches the Workspace E2E workflow against
// a live preview, it records the intent: the PR, environment, branch and
// head, the deployment and runtime generation of the coverage target, the
// flows requested and dispatched, and the digests of the run history and
// publication it observed. Each runtime generation at a head keeps at most one
// intent per observed history at
// `previewDispatchKey(environmentId, headSha, generation, historyDigest)` in
// the per-PR state bucket. The key names no workflow or flow selection, so
// two controllers that observed the same history never both launch, whatever
// flows each selected. It is written once with `ifGenerationMatch=0`, never
// replaced and never replayed: an ambiguous upload stays refused, and a later
// read finds whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the live head, the five-string coverage target of its live
// deployment and the observed history digest alone; no caller supplies a key,
// workflow, ref or URL, and no deployment request or other record stands in
// for it. A Dependabot branch never has an intent. The caller decides whether
// to dispatch and verifies the authority, the approval ledger, the run
// history and the publication; this module checks only the form and binds the
// intent to the environment, its PR, its live branch, head and deployment, the
// runtime generation and the history. An intent is accepted only as the sole
// original generation of its key, with no replaced or soft-deleted
// generation, pinned across metadata, content and listing, and only as
// exactly its canonical bytes. No provider message, body or credential leaves
// this module.
import { buildRecordScope } from "./build-record.mjs";
import { hexDigestPattern, immutableJournal } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import {
  canonicalPreviewDispatch,
  decodePreviewDispatch,
  maxPreviewDispatchBytes,
  previewDispatchKey,
  previewDispatchSchema,
} from "./preview-dispatch-record.mjs";
import { copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { createPreviewDispatchRecord, readPreviewDispatchHistory } from "./record-storage-write.mjs";

export { previewDispatchKey, previewDispatchSchema };

/**
 * The intent's bucket, key and binding, only for a canonical desired
 * environment on a requestable branch, a coverage target of exactly that
 * environment, PR and head, and a lowercase hex history digest.
 */
const dispatchScope = ({ desired, target, historyDigest }) => {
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
    typeof historyDigest !== "string" ||
    !hexDigestPattern.test(historyDigest)
  ) {
    return undefined;
  }
  return {
    bucket: scope.bucket,
    key: previewDispatchKey(scope.environmentId, headSha, coverage.generation, historyDigest),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef,
    deploymentId: coverage.deployment_id,
    generation: coverage.generation,
    historyDigest,
  };
};

const journal = immutableJournal({
  scopeOf: dispatchScope,
  canonicalize: canonicalPreviewDispatch,
  decode: decodePreviewDispatch,
  limit: maxPreviewDispatchBytes,
  create: createPreviewDispatchRecord,
  readHistory: readPreviewDispatchHistory,
});

/**
 * Records the intent to dispatch E2E flows against `target` after observing
 * `historyDigest`, as the first and only generation of its key, asking
 * `authorize` once just before the upload; only a literal `true` authorizes.
 * Resolves to `{ state: "created", generation }` only after the stored bytes
 * read back exactly, pinned to that generation. Reasons: `invalid-input`,
 * `unverified`, `history-present`, `unauthorized`, `write-conflict`,
 * `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, target: unknown, historyDigest: unknown,
 *   accessToken: unknown, request: unknown, entry: unknown,
 *   authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writePreviewDispatch = (input) => journal.write(input);

/**
 * Reads the intent for `target` and `historyDigest`. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical intent of this
 * environment, PR, branch, head, deployment, runtime generation and history,
 * stored as the sole original generation of its key; to `undefined` on any
 * doubt, including a missing intent. Never writes and never throws.
 * @param {{ desired: unknown, target: unknown, historyDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readPreviewDispatch = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the intent for
 * `target` and `historyDigest`. Resolves to `false` on any doubt; never writes
 * and never throws.
 * @param {{ desired: unknown, target: unknown, historyDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedPreviewDispatch = (input) => journal.unused(input);
