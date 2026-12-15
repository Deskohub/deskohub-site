// Conditional approval of one PR's on-demand Workspace preview.
//
// `writePreviewApproval` upserts one approval row into the repository-wide
// approval record that `readPreviewApprovalRecord` reads, and only from the
// generation the caller verified. In order, stopping at the first doubt:
//
// 1. require exactly one valid approval row of this repository (seven
//    strings) and a positive decimal `generation`;
// 2. read the record afresh and require that same generation; a missing,
//    foreign or invalid record is never created or repaired;
// 3. replace the row of the approval's PR, or append one, keeping every
//    other row as it is, and require the whole new set to pass the reader's
//    validation, including unique PRs, head refs, deployments and Neon
//    branches, within 256 KiB;
// 4. require `await authorize() === true`; the caller supplies the protected
//    authorization. An approval already recorded exactly is authorized too,
//    then confirmed unchanged by another read and reported as `unchanged`;
// 5. upload the new record with `ifGenerationMatch: generation`, so a
//    concurrent change is never overwritten;
// 6. read the record again and require the generation the upload returned
//    with exactly the written set.
//
// Resolves to `{ state: "approved" | "unchanged", generation }` or to
// `{ state: "refused", reason }` with a fixed reason. A lost, failed or
// unexpected write response is `write-unconfirmed`: the record may or may not
// have changed, so nothing is retried or recovered. No provider message, body
// or credential leaves this module, and no default transport exists: the
// caller injects `request`.
import { isDeepStrictEqual } from "node:util";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  approvalRecordBytes,
  approvalRecordKey,
  exactApprovalRow,
  readPreviewApprovalRecord,
} from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { accessTokenPattern } from "./inventory-evidence.mjs";
import { replaceStoredRecord } from "./record-storage-write.mjs";

const scope = { bucket: previewEnvironmentState.bucket, key: approvalRecordKey };

const refused = (reason) => ({ state: "refused", reason });

const authorized = async (authorize) => {
  try {
    return (await authorize()) === true;
  } catch {
    return false;
  }
};

/**
 * Approves one PR's preview with a conditional write of the approval record.
 * @param {{
 *   approval: unknown,
 *   generation: unknown,
 *   accessToken: unknown,
 *   request: typeof fetch,
 *   authorize: () => boolean | Promise<boolean>,
 * }} input
 * @returns {Promise<
 *   | { state: "approved" | "unchanged", generation: string }
 *   | { state: "refused", reason: string }>}
 */
export const writePreviewApproval = async ({ approval, generation, accessToken, request, authorize } = {}) => {
  if (typeof request !== "function" || typeof authorize !== "function") return refused("invalid-input");
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return refused("invalid-input");
  if (typeof generation !== "string" || !decimalPattern.test(generation)) return refused("invalid-input");
  const row = exactApprovalRow(approval);
  if (!row) return refused("invalid-approval");

  const source = { accessToken, request };
  const before = await readPreviewApprovalRecord(source);
  if (!before) return refused("record-unverified");
  if (before.generation !== generation) return refused("record-changed");

  const index = before.approvals.findIndex((other) => other.pr_number === row.pr_number);
  if (index !== -1 && isDeepStrictEqual(before.approvals[index], row)) {
    if (!(await authorized(authorize))) return refused("unauthorized");
    const again = await readPreviewApprovalRecord(source);
    if (!again) return refused("record-unverified");
    if (again.generation !== generation || !isDeepStrictEqual(again.approvals, before.approvals)) {
      return refused("record-changed");
    }
    return { state: "unchanged", generation };
  }

  const approvals = index === -1
    ? [...before.approvals, row]
    : before.approvals.map((other, position) => (position === index ? row : other));
  const bytes = approvalRecordBytes(approvals);
  if (!bytes) return refused("approval-conflict");

  if (!(await authorized(authorize))) return refused("unauthorized");

  let written;
  try {
    written = await replaceStoredRecord(request, accessToken, scope, generation, bytes);
  } catch (error) {
    return refused(error?.reason === "write-conflict" ? "write-conflict" : "write-unconfirmed");
  }

  // The upload's own answer is not enough: confirm the live object holds
  // exactly the written set, at the generation the upload returned.
  const after = await readPreviewApprovalRecord(source);
  if (!after || after.generation !== written || !isDeepStrictEqual(after.approvals, approvals)) {
    return refused("write-unconfirmed");
  }
  return { state: "approved", generation: written };
};
