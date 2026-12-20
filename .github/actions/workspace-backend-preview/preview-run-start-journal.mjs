// E2E run start journal of one PR's on-demand Workspace preview.
//
// After a protected controller dispatches the Workspace E2E workflow against
// a live preview and GitHub names the run it started, the controller records
// the start: the PR, environment, head, deployment and runtime generation of
// the coverage target, the returned E2E run ID, the observed run history and
// the storage generation and digest of the original dispatch intent. Each run
// against a runtime generation at a head keeps at most one start at
// `previewRunStartKey(environmentId, headSha, generation, runId)` in the
// per-PR state bucket. It is written once with `ifGenerationMatch=0`, never
// replaced and never replayed: an ambiguous upload stays refused, and a later
// read finds whatever the bucket kept.
//
// The environment, key and bucket derive from the canonical desired
// environment of the live head, the five-string coverage target of its live
// deployment and the returned run ID alone; no caller supplies a key,
// workflow, ref or URL, and no dispatch intent or other record stands in for
// it. A Dependabot branch never has a start. The caller verifies the
// authority, the dispatch intent the start names and every link between
// them; this module checks only the form and binds the start to the
// environment, its PR, head and deployment, the runtime generation and the
// run. A start is accepted only as the sole original generation of its key,
// with no replaced or soft-deleted generation, pinned across metadata,
// content and listing, and only as exactly its canonical bytes. No provider
// message, body or credential leaves this module.
import { buildRecordScope } from "./build-record.mjs";
import { immutableJournal } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { copyCoverageTarget } from "./preview-flow-coverage.mjs";
import {
  canonicalPreviewRunStart,
  decodePreviewRunStart,
  maxPreviewRunStartBytes,
  previewRunStartKey,
  previewRunStartSchema,
} from "./preview-run-start-record.mjs";
import { createPreviewRunStartRecord, readPreviewRunStartHistory } from "./record-storage-write.mjs";
import { isGitHubIdString } from "./target.mjs";

export { previewRunStartKey, previewRunStartSchema };

/**
 * The start's bucket, key and binding, only for a canonical desired
 * environment on a requestable branch, a coverage target of exactly that
 * environment, PR and head, and a GitHub run ID string.
 */
const runStartScope = ({ desired, target, runId }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  if (!requestableRef(scope.canonical.branch.head_ref)) return undefined;
  const coverage = copyCoverageTarget(target);
  if (
    !coverage ||
    coverage.environment_id !== scope.environmentId ||
    coverage.pr_number !== scope.prNumber ||
    coverage.head_sha !== headSha ||
    !isGitHubIdString(runId)
  ) {
    return undefined;
  }
  return {
    bucket: scope.bucket,
    key: previewRunStartKey(scope.environmentId, headSha, coverage.generation, runId),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    deploymentId: coverage.deployment_id,
    generation: coverage.generation,
    runId,
  };
};

const journal = immutableJournal({
  scopeOf: runStartScope,
  canonicalize: canonicalPreviewRunStart,
  decode: decodePreviewRunStart,
  limit: maxPreviewRunStartBytes,
  create: createPreviewRunStartRecord,
  readHistory: readPreviewRunStartHistory,
});

/**
 * Records the start of E2E run `runId` against `target`, as the first and
 * only generation of its key, asking `authorize` once just before the upload;
 * only a literal `true` authorizes. Resolves to `{ state: "created",
 * generation }` only after the stored bytes read back exactly, pinned to that
 * generation. Reasons: `invalid-input`, `unverified`, `history-present`,
 * `unauthorized`, `write-conflict`, `write-unconfirmed`. Never retries and
 * never throws.
 * @param {{ desired: unknown, target: unknown, runId: unknown,
 *   accessToken: unknown, request: unknown, entry: unknown,
 *   authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writePreviewRunStart = (input) => journal.write(input);

/**
 * Reads the start of E2E run `runId` against `target`. Resolves to
 * `{ generation, createdAt, entry }` only for the canonical start of this
 * environment, PR, head, deployment, runtime generation and run, stored as
 * the sole original generation of its key; to `undefined` on any doubt,
 * including a missing start. Never writes and never throws.
 * @param {{ desired: unknown, target: unknown, runId: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, entry: Record<string, string> } | undefined>}
 */
export const readPreviewRunStart = (input) => journal.read(input);

/**
 * Whether the state bucket, verified in the sandbox project, positively
 * reports no live, noncurrent or soft-deleted generation of the start of
 * E2E run `runId` against `target`. Resolves to `false` on any doubt; never
 * writes and never throws.
 * @param {{ desired: unknown, target: unknown, runId: unknown,
 *   accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedPreviewRunStart = (input) => journal.unused(input);
