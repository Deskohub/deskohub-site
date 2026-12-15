// The closure target of one closed PR's preview, resolved from the approval
// record alone.
//
// `resolveClosureTarget` is synchronous and pure: it reads no environment,
// provider or clock. It takes a record exactly as `readPreviewApprovalRecord`
// returns it, `{ generation, approvals }`, and the PR, head SHA and protected
// Neon project the caller pinned. It returns a fresh canonical
// `desiredPreviewEnvironment` only when the whole record is valid, exactly one
// row names that PR, and that row binds the same head SHA and protected Neon
// project. Every other input, including a doubtful record, a second row of the
// PR or a row shared with another PR, resolves to `undefined`. The result names
// a target to inspect; it grants no authority and authorizes no deletion.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordBytes, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { prNumberPattern, projectIdPattern, repositoryId, shaPattern } from "./target.mjs";

const recordKeys = ["generation", "approvals"];

/** Exact copies of every row of a whole valid record, or `undefined`. */
const approvalsOf = (record) => {
  if (
    !isObject(record) ||
    !hasExactKeys(record, recordKeys) ||
    typeof record.generation !== "string" ||
    !decimalPattern.test(record.generation) ||
    !Array.isArray(record.approvals)
  ) {
    return undefined;
  }
  const approvals = Array.from(record.approvals, exactApprovalRow);
  if (!approvals.every(Boolean)) return undefined;
  // The reader's own whole-set check: no shared PR, ref, deployment or branch.
  return approvalRecordBytes(approvals) === undefined ? undefined : approvals;
};

const desiredOf = (approval) => {
  try {
    return canonicalDesired(
      desiredPreviewEnvironment({
        repository_id: repositoryId,
        pr_number: approval.pr_number,
        head_sha: approval.head_sha,
        head_ref: approval.head_ref,
      })
    );
  } catch {
    return undefined;
  }
};

/**
 * The canonical desired environment of the one approval of `prNumber` that
 * binds `headSha` and `neonProjectId`, or `undefined` on any doubt.
 * @param {{
 *   record: unknown,
 *   prNumber: unknown,
 *   headSha: unknown,
 *   neonProjectId: unknown,
 * }} input
 * @returns {ReturnType<typeof desiredPreviewEnvironment> | undefined}
 */
export const resolveClosureTarget = ({ record, prNumber, headSha, neonProjectId } = {}) => {
  if (
    typeof prNumber !== "string" ||
    !prNumberPattern.test(prNumber) ||
    typeof headSha !== "string" ||
    !shaPattern.test(headSha) ||
    typeof neonProjectId !== "string" ||
    !projectIdPattern.test(neonProjectId)
  ) {
    return undefined;
  }
  const approvals = approvalsOf(record);
  if (!approvals) return undefined;
  const own = approvals.filter((row) => row.pr_number === prNumber);
  if (own.length !== 1) return undefined;
  const [approval] = own;
  if (approval.head_sha !== headSha || approval.neon_project_id !== neonProjectId) return undefined;
  const desired = desiredOf(approval);
  // The build controller's own selection must pick the same row.
  if (!desired || !isDeepStrictEqual(currentBuildApproval(approvals, desired), approval)) return undefined;
  return desired;
};
