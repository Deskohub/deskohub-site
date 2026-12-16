import { approvalRecordBytes, approvalRecordKey, readPreviewApprovalRecord } from "./approval-record.mjs";
import { createInitialRecord } from "./record-storage-write.mjs";
import { accessTokenPattern, refuse } from "./inventory-evidence.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

// Explicit trusted owner setup. Neither an approval writer nor a build can
// request initialization by presenting a failed read or a missing generation.
async function initialize({ operatorAccessToken: accessToken, request } = {}) {
  if (typeof request !== "function" || typeof accessToken !== "string" ||
      !accessTokenPattern.test(accessToken)) return refuse("invalid-input");

  const operator = { accessToken, request };
  const verified = () => inspectPreviewSandbox(operator)
    .then(({ state }) => state === "verified", () => false);
  if (!await verified()) return refuse("sandbox-unverified");
  const created = await createInitialRecord({
    ...operator,
    key: approvalRecordKey,
    authorize: verified,
    bytes: new TextEncoder().encode(approvalRecordBytes([])),
  });
  if (created.state !== "created") {
    return created.reason === "unauthorized" ? refuse("sandbox-changed") : created;
  }

  if (!await verified()) return refuse("sandbox-changed");
  const after = await readPreviewApprovalRecord(operator);
  if (!after || after.generation !== created.generation || after.approvals.length !== 0) {
    return refuse("write-unconfirmed");
  }
  return { state: "initialized" };
}

export const initializePreviewApprovals = (input) =>
  initialize(input).catch(() => refuse("write-unconfirmed"));
