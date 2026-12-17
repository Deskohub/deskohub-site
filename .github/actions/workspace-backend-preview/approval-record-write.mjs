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
//
// `retirePreviewApproval` removes one exact approval row from the same
// record, again only from the generation the caller verified. It copies its
// input synchronously and accepts only plain objects of exactly the declared
// own data properties. It requires the PR's recorded row to equal the given
// row in all seven fields, never selecting a row by PR or branch alone, and
// never creates, repairs or upserts anything. Every other row keeps its place
// and values; an empty set remains a valid record. It asks `authorize` once,
// then makes one conditional upload confirmed by readback like the approval
// writer. Nothing is deleted, retried or recovered.
import { isDeepStrictEqual } from "node:util";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  approvalKeys,
  proposedApprovalRecord,
  approvalRecordKey,
  exactApprovalRow,
  readPreviewApprovalRecord,
  retiredApprovalRecord,
} from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { accessTokenPattern, copyDataFields } from "./inventory-evidence.mjs";
import { authorizeRecordWrite, replaceStoredRecord } from "./record-storage-write.mjs";

const scope = { bucket: previewEnvironmentState.bucket, key: approvalRecordKey };

const refused = (reason) => ({ state: "refused", reason });

/**
 * One conditional replacement of the record at `generation` with the verified
 * `bytes` of `approvals`. Resolves to the new generation only after a fresh
 * read finds exactly `approvals` there; otherwise to a refusal.
 */
const replaceApprovals = async (source, generation, approvals, bytes) => {
  let written;
  try {
    written = await replaceStoredRecord(source.request, source.accessToken, scope, generation, bytes);
  } catch (error) {
    return refused(error?.reason === "write-conflict" ? "write-conflict" : "write-unconfirmed");
  }

  // The upload's own answer is not enough: confirm the live object holds
  // exactly the written set, at the generation the upload returned.
  const after = await readPreviewApprovalRecord(source);
  if (!after || after.generation !== written || written === generation ||
      !isDeepStrictEqual(after.approvals, approvals)) {
    return refused("write-unconfirmed");
  }
  return { generation: written };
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
    if (!(await authorizeRecordWrite(authorize))) return refused("unauthorized");
    const again = await readPreviewApprovalRecord(source);
    if (!again) return refused("record-unverified");
    if (again.generation !== generation || !isDeepStrictEqual(again.approvals, before.approvals)) {
      return refused("record-changed");
    }
    return { state: "unchanged", generation };
  }

  const { approvals, bytes } = proposedApprovalRecord(before.approvals, row);
  if (!bytes) return refused("approval-conflict");

  if (!(await authorizeRecordWrite(authorize))) return refused("unauthorized");

  const replaced = await replaceApprovals(source, generation, approvals, bytes);
  return replaced.state ? replaced : { state: "approved", generation: replaced.generation };
};

const retirementInputKeys = ["approval", "generation", "accessToken", "request", "authorize"];

const ownDataFields = (value, names) => {
  try {
    return copyDataFields(value, names);
  } catch {
    return undefined;
  }
};

/** The retirement input, copied before any await, or a refusal. */
const readRetirement = (input) => {
  const fields = ownDataFields(input, retirementInputKeys);
  if (!fields) return refused("invalid-input");
  const { approval, generation, accessToken, request, authorize } = fields;
  if (typeof request !== "function" || typeof authorize !== "function") return refused("invalid-input");
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return refused("invalid-input");
  if (typeof generation !== "string" || !decimalPattern.test(generation)) return refused("invalid-input");
  const copied = ownDataFields(approval, approvalKeys);
  const row = copied && exactApprovalRow(copied);
  if (!row) return refused("invalid-approval");
  return { row, generation, source: { accessToken, request }, authorize };
};

/**
 * Retires one PR's exact approval with a conditional write of the approval
 * record. Reasons: `invalid-input`, `invalid-approval`, `record-unverified`,
 * `record-changed`, `approval-absent`, `approval-changed`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never throws.
 * @param {{
 *   approval: unknown,
 *   generation: unknown,
 *   accessToken: unknown,
 *   request: typeof fetch,
 *   authorize: () => boolean | Promise<boolean>,
 * }} input
 * @returns {Promise<
 *   | { state: "retired", generation: string }
 *   | { state: "refused", reason: string }>}
 */
export const retirePreviewApproval = async (input) => {
  try {
    // Everything the call uses is copied here, before the first await.
    const retirement = readRetirement(input);
    if (retirement.state) return retirement;
    const { row, generation, source, authorize } = retirement;

    const before = await readPreviewApprovalRecord(source);
    if (!before) return refused("record-unverified");
    if (before.generation !== generation) return refused("record-changed");

    // The reader guarantees at most one row per PR; that row must be the
    // given approval in every field.
    const index = before.approvals.findIndex((other) => other.pr_number === row.pr_number);
    if (index === -1) return refused("approval-absent");
    if (!isDeepStrictEqual(before.approvals[index], row)) return refused("approval-changed");

    const { approvals, bytes } = retiredApprovalRecord(before.approvals, index);
    if (!bytes) return refused("record-unverified");

    if (!(await authorizeRecordWrite(authorize))) return refused("unauthorized");

    const replaced = await replaceApprovals(source, generation, approvals, bytes);
    return replaced.state ? replaced : { state: "retired", generation: replaced.generation };
  } catch {
    return refused("write-unconfirmed");
  }
};
