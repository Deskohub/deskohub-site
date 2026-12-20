// E2E status intent, receipt and ledger journal of one PR's on-demand
// Workspace preview.
//
// Before a protected controller POSTs the `Workspace E2E` commit status at a
// live preview's head SHA, it records the intent: the PR, environment, branch
// and head, the deployment and runtime generation of the coverage target, the
// requested and decided flows, the verdict kind, and the digests of the run
// history, publication, outcome evidence and pre-POST commit status history it
// observed. Each environment at a head keeps at most one intent per pre-POST
// status history at `previewStatusKey(environmentId, headSha, beforeDigest)`
// in the per-PR state bucket, and at most one paired receipt at
// `previewStatusReceiptKey(environmentId, headSha, beforeDigest)` after the
// posted commit status is observed. Neither key names a run, attempt, flow,
// approval or runtime generation, so two controllers that observed the same
// status history never both POST, even when an earlier POST reply was lost
// before GitHub's status history showed the accepted row. Both records are
// written once with `ifGenerationMatch=0`, never replaced and never replayed:
// an ambiguous upload stays refused, and a later read finds whatever the
// bucket kept. `readPreviewStatusLedger` lists both prefixes for one head,
// pairs every intent with its receipt if present, and rereads both listings
// for stability so a later GitHub history digest cannot bypass an unresolved
// earlier intent.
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
import { hexDigestPattern, immutableJournal } from "./immutable-record.mjs";
import { previewStatusTargetScope, readStatusLedger } from "./preview-status-history.mjs";
import {
  canonicalPreviewStatusReceipt,
  decodePreviewStatusReceipt,
  maxPreviewStatusReceiptBytes,
  previewStatusReceiptKey,
  previewStatusReceiptSchema,
} from "./preview-status-receipt.mjs";
import {
  canonicalPreviewStatus,
  decodePreviewStatus,
  maxPreviewStatusBytes,
  previewStatusKey,
  previewStatusSchema,
} from "./preview-status-record.mjs";
import {
  createPreviewStatusReceiptRecord,
  createPreviewStatusRecord,
  readPreviewStatusHistory,
  readPreviewStatusReceiptHistory,
} from "./record-storage-write.mjs";

export { previewStatusKey, previewStatusReceiptKey, previewStatusReceiptSchema, previewStatusSchema };

/**
 * The intent or receipt bucket, key and binding, only for a canonical desired
 * environment on a requestable branch, a coverage target of exactly that
 * environment, PR and head, and a lowercase hex pre-POST status history digest.
 */
const keyedStatusScope = (keyFor) => ({ desired, target, beforeDigest }) => {
  const scope = previewStatusTargetScope({ desired, target });
  if (!scope || typeof beforeDigest !== "string" || !hexDigestPattern.test(beforeDigest)) return undefined;
  return {
    bucket: scope.bucket,
    key: keyFor(scope.environmentId, scope.headSha, beforeDigest),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha: scope.headSha,
    headRef: scope.headRef,
    deploymentId: scope.deploymentId,
    generation: scope.generation,
    beforeDigest,
  };
};

const journal = immutableJournal({
  scopeOf: keyedStatusScope(previewStatusKey),
  canonicalize: canonicalPreviewStatus,
  decode: decodePreviewStatus,
  limit: maxPreviewStatusBytes,
  create: createPreviewStatusRecord,
  readHistory: readPreviewStatusHistory,
});

const receiptJournal = immutableJournal({
  scopeOf: keyedStatusScope(previewStatusReceiptKey),
  canonicalize: canonicalPreviewStatusReceipt,
  decode: decodePreviewStatusReceipt,
  limit: maxPreviewStatusReceiptBytes,
  create: createPreviewStatusReceiptRecord,
  readHistory: readPreviewStatusReceiptHistory,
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

/**
 * Records the receipt for a posted `Workspace E2E` commit status for `target`
 * and `beforeDigest`, as the first and only generation of its key, asking
 * `authorize` once just before the upload; only a literal `true` authorizes.
 * Resolves to `{ state: "created", generation }` only after the stored bytes
 * read back exactly, pinned to that generation. Reasons: `invalid-input`,
 * `unverified`, `history-present`, `unauthorized`, `write-conflict`,
 * `write-unconfirmed`. Never retries and never throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown, entry: unknown,
 *   authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writePreviewStatusReceipt = (input) => receiptJournal.write(input);

/**
 * Reads the status receipt for `target` and `beforeDigest`. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical receipt of this
 * environment, PR, branch, head, deployment, runtime generation and pre-POST
 * status history, stored as the sole original generation of its key; to
 * `undefined` on any doubt, including a missing receipt. Never writes and never
 * throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readPreviewStatusReceipt = (input) => receiptJournal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the status receipt
 * for `target` and `beforeDigest`. Resolves to `false` on any doubt; never
 * writes and never throws.
 * @param {{ desired: unknown, target: unknown, beforeDigest: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedPreviewStatusReceipt = (input) => receiptJournal.unused(input);

/**
 * Reads the complete E2E status intent and receipt ledger for `desired` and
 * `target`. Resolves to an array of `{ intent, receipt }` in canonical
 * lexicographic `before_digest` order (`receipt` is `undefined` for an
 * unpaired intent), `[]` when empty, or `undefined` on any doubt. Never writes
 * and never throws.
 * @param {{ desired: unknown, target: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<Array<{
 *   intent: { generation: string, createdAt: string, entry: Record<string, string> },
 *   receipt: { generation: string, createdAt: string, entry: Record<string, string> } | undefined,
 * }> | undefined>}
 */
export const readPreviewStatusLedger = (input) =>
  readStatusLedger(input, { readIntent: readPreviewStatusIntent, readReceipt: readPreviewStatusReceipt });
