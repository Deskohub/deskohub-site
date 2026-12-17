// Preview change journal of one PR's on-demand Workspace preview.
//
// Before a protected controller hands a PR's preview from its outgoing head
// to the incoming one, it records the change: the incoming head and Vercel
// deployment, the outgoing head, deployment and image, and the authority it
// acted on. A handoff after an earlier completed one also names the digest of
// the previous change and publishing record, under the successive schema;
// both forms share the key, so neither can replay or replace the other, and
// the caller checks which form its history needs. Each incoming head of an
// environment keeps at most one change at
// `previewChangeKey(environmentId, headSha)` in the per-PR state bucket. It is
// written once with `ifGenerationMatch=0`, never replaced and never replayed:
// an ambiguous upload stays refused, and a later read finds whatever the
// bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the incoming head alone; no caller supplies a key, target,
// ref or URL, and no closure receipt, other head or other PR stands in for
// it. The caller verifies all evidence, the actual authority and the
// relations to the ledger, build and outgoing revision; this module checks
// only the form and binds the change to the environment, its PR, its live
// branch and the incoming head. A change is accepted only as the sole
// original generation of its key, with no replaced or soft-deleted
// generation, pinned across metadata, content and listing, and only as
// exactly its canonical bytes. No provider message, body or credential leaves
// this module.
import { buildRecordScope } from "./build-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import {
  canonicalPreviewChange,
  decodePreviewChange,
  maxPreviewChangeBytes,
  previewChangeKey,
  previewChangeSchema,
  successivePreviewChangeSchema,
} from "./preview-change-record.mjs";
import { createPreviewChangeRecord, readPreviewChangeHistory } from "./record-storage-write.mjs";

export { previewChangeKey, previewChangeSchema, successivePreviewChangeSchema };

/** The change's bucket, key and binding, only for a canonical desired environment of the incoming head. */
const changeScope = ({ desired }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  return {
    bucket: scope.bucket,
    key: previewChangeKey(scope.environmentId, headSha),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef: scope.canonical.branch.head_ref,
  };
};

const journal = immutableJournal({
  scopeOf: changeScope,
  canonicalize: canonicalPreviewChange,
  decode: decodePreviewChange,
  limit: maxPreviewChangeBytes,
  create: createPreviewChangeRecord,
  readHistory: readPreviewChangeHistory,
});

/**
 * Records the change to the incoming head `desired` names as the first and
 * only generation of its key, asking `authorize` once just before the upload;
 * only a literal `true` authorizes. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown,
 *   entry: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writePreviewChange = (input) => journal.write(input);

/**
 * Reads the change to the incoming head `desired` names. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical change of this
 * environment, PR, branch and incoming head, stored as the sole original
 * generation of its key; to `undefined` on any doubt, including a missing
 * change. Never writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readPreviewChange = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the change to the
 * incoming head `desired` names. Resolves to `false` on any doubt; never
 * writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedPreviewChange = (input) => journal.unused(input);
