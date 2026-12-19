// Read-only approval record of on-demand Workspace previews.
//
// One object in the sandbox state bucket, `approvalRecordKey`, holds the
// complete set of current per-PR provider approvals of this repository, as
// `previewProviderInventory` and the build controller consume them. Only a
// trusted, protected writer may replace it (`approval-record-write.mjs`);
// this module never writes.
//
// `readPreviewApprovals` reads it afresh on every call with the same
// generation-pinned GETs as the build record (`readPinnedObject`): the bucket
// must belong to the sandbox project, and the bytes must come from the
// generation the metadata named, so a concurrent replacement fails instead of
// mixing two versions. It resolves to the whole validated array, possibly
// empty, or to `undefined` on any doubt: a missing object, a foreign
// repository, a malformed or reserved row, or two rows that share a PR, a
// Vercel deployment or a Neon project and branch. A partial set never
// resolves. `readPreviewApprovalRecord` also returns the generation it read,
// for a conditional writer. No provider message, body or credential leaves
// this module.
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPinnedObject } from "./build-record.mjs";
import { accessTokenPattern, hasExactKeys, hasStringFields, isObject } from "./inventory-evidence.mjs";
import { approvalSnapshot } from "./provider-inventory.mjs";
import { canonicalRef, repositoryId } from "./target.mjs";

export const approvalRecordSchema = "workspace-preview-approvals/v1";

const repository = String(repositoryId);
export const approvalRecordKey = `preview-approvals/v1/${repository}.json`;
export const maxApprovalRecordBytes = 256 * 1024;

const recordKeys = ["schema", "repository_id", "approvals"];
export const approvalKeys = Object.freeze([
  "repository_id",
  "pr_number",
  "head_sha",
  "head_ref",
  "vercel_deployment_id",
  "neon_project_id",
  "neon_branch_id",
]);

/** One row: exactly the approval's keys, every value a string of this repository. */
const isApprovalRow = (row) =>
  hasStringFields(row, approvalKeys) &&
  row.repository_id === repository &&
  canonicalRef(row.head_ref);

/**
 * A fresh copy of one approval row, only when it is exactly the seven string
 * fields of a valid approval of this repository; otherwise `undefined`.
 */
export const exactApprovalRow = (row) => {
  if (!isApprovalRow(row)) return undefined;
  const [copy] = approvalSnapshot([row]) ?? [];
  return copy && approvalKeys.every((key) => copy[key] === row[key]) ? copy : undefined;
};

/** Whether no two rows share a value that `identity` derives. */
const unique = (rows, identity) => new Set(rows.map(identity)).size === rows.length;

/**
 * The validated approvals of a parsed record body, or `undefined`: the exact
 * record shape, every row valid, and no shared PR, head ref, deployment or
 * Neon branch. Shared by every reader of a stored ledger version.
 */
export const decodeApprovalRecord = (body) => {
  if (
    !isObject(body) ||
    !hasExactKeys(body, recordKeys) ||
    body.schema !== approvalRecordSchema ||
    body.repository_id !== repository ||
    !Array.isArray(body.approvals) ||
    !body.approvals.every(isApprovalRow)
  ) {
    return undefined;
  }
  const approvals = approvalSnapshot(body.approvals);
  if (
    !approvals ||
    !unique(approvals, (row) => row.pr_number) ||
    !unique(approvals, (row) => row.head_ref) ||
    !unique(approvals, (row) => row.vercel_deployment_id) ||
    !unique(approvals, (row) => `${row.neon_project_id}/${row.neon_branch_id}`)
  ) {
    return undefined;
  }
  return approvals;
};

/**
 * The serialized record of `approvals`, only when the reader would accept it
 * in full: every row valid, no shared PR, head ref, deployment or Neon
 * branch, and at most 256 KiB. Otherwise `undefined`.
 * @param {unknown} approvals
 * @returns {string | undefined}
 */
export const approvalRecordBytes = (approvals) => {
  const record = { schema: approvalRecordSchema, repository_id: repository, approvals };
  if (!decodeApprovalRecord(record)) return undefined;
  const bytes = JSON.stringify(record);
  return new TextEncoder().encode(bytes).byteLength <= maxApprovalRecordBytes ? bytes : undefined;
};

/**
 * Reads the complete current set of preview approvals with the generation it
 * was read at. Resolves to `{ generation, approvals }` with fresh copies of
 * every row, or `undefined` whenever anything is unverified. Never throws and
 * never caches.
 * @param {{ accessToken: unknown, request: typeof fetch }} input
 * @returns {Promise<{
 *   generation: string,
 *   approvals: import("./provider-inventory.mjs").PreviewProviderApproval[],
 * } | undefined>}
 */
export const readPreviewApprovalRecord = async ({ accessToken, request } = {}) => {
  if (typeof request !== "function") return undefined;
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return undefined;
  try {
    const { generation, body } = await readPinnedObject({
      request,
      accessToken,
      bucket: previewEnvironmentState.bucket,
      key: approvalRecordKey,
      limit: maxApprovalRecordBytes,
    });
    const approvals = decodeApprovalRecord(body);
    return approvals && { generation, approvals };
  } catch {
    return undefined;
  }
};

/**
 * Reads the complete current set of preview approvals. Resolves to fresh
 * copies of every row, or `undefined` whenever anything is unverified. Never
 * throws and never caches.
 * @param {{ accessToken: unknown, request: typeof fetch }} input
 * @returns {Promise<import("./provider-inventory.mjs").PreviewProviderApproval[] | undefined>}
 */
export const readPreviewApprovals = async (input) => (await readPreviewApprovalRecord(input))?.approvals;

// Preparation and the writer must evaluate the same replacement and size
// limit. Both callers supply a validated record and an exact approval row.
export const proposedApprovalRecord = (current, row) => {
  const index = current.findIndex((other) => other.pr_number === row.pr_number);
  const approvals = current.slice();
  approvals[index === -1 ? approvals.length : index] = row;
  return { approvals, bytes: approvalRecordBytes(approvals) };
};

// The retirement writer removes one validated row by index and keeps every
// other row, in order, under the same reader validation and size limit.
export const retiredApprovalRecord = (current, index) => {
  const approvals = current.filter((_, other) => other !== index);
  return { approvals, bytes: approvalRecordBytes(approvals) };
};
