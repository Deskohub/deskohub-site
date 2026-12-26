// The protected jobs retain this line across the isolated build. The candidate
// gets only the public artifact name from prepareBuildHandoff. A receipt never
// replaces the controller's live authority and generation checks.
import { deepFreeze } from "../../../packages/workspace-cloud-run/src/data-fields.mjs";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { buildRecordFor, buildRecordScope, decimalPattern, readClaim } from "./build-record.mjs";
import { copyDataFields, hexDigestPattern, isPlainData, isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalDesired, claimKeys, requestableRef } from "./inventory-scope.mjs";

export const buildReceiptSchema = "workspace-preview-build-receipt/v1";
export const buildReceiptKinds = Object.freeze(["initial", "changed"]);
export const maxBuildReceiptLength = 4096;

const initialReceiptKeys = ["claim", "generation", "approval", "repositoryIdentity"];
const changedReceiptKeys = [
  "claim", "generation", "approval", "approvalGeneration", "repositoryIdentity",
  "changeGeneration", "changeDigest", "serviceDigest",
];
const scopeKeys = ["kind", "workflowId", "runId", "runAttempt", "workflowSha", "desired"];
const decimal = (value) => typeof value === "string" && decimalPattern.test(value);
const digest = (value) => typeof value === "string" && hexDigestPattern.test(value);
const boundedLine = (value) =>
  typeof value === "string" && value.length <= maxBuildReceiptLength && /^[ -~]+$/.test(value);

const serializeEnvelope = (kind, receipt) =>
  JSON.stringify({ schema: buildReceiptSchema, kind, receipt });

// Reuse the same record and approval readers as the live checks. Derive the
// record name from the approval, so the two cannot describe different PRs.
function canonicalReceipt(value, kind) {
  const receipt = copyDataFields(value, kind === "changed" ? changedReceiptKeys : initialReceiptKeys);
  if (!receipt || !decimal(receipt.generation)) return;
  if (kind === "changed" && !(
    decimal(receipt.approvalGeneration) && decimal(receipt.changeGeneration) &&
    digest(receipt.changeDigest) && digest(receipt.serviceDigest)
  )) return;

  const approval = copyDataFields(receipt.approval, approvalKeys);
  if (!exactApprovalRow(approval) || !requestableRef(approval.head_ref)) return;
  const identity = copyDataFields(receipt.repositoryIdentity, ["generation", "created"]);
  if (!identity || !decimal(identity.generation) ||
      !isUtcTimestamp(identity.created, { fractionalSeconds: true })) return;

  const claim = copyDataFields(receipt.claim, claimKeys);
  if (!claim || !decimal(claim.workflow_id) || claim.run_attempt !== "1" ||
      claim.workflow_sha === claim.head_sha || claim.head_sha !== approval.head_sha) return;
  const scope = buildRecordScope(desiredPreviewEnvironment(approval));
  if (!scope) return;
  receipt.claim = readClaim(buildRecordFor(claim, true), scope, claim.workflow_id);
  receipt.approval = approval;
  receipt.repositoryIdentity = identity;
  return receipt;
}

function matchesScope({ claim, approval }, scope) {
  const desired = canonicalDesired(scope.desired);
  return !!desired &&
    claim.repository_id === desired.resources.repository_id &&
    claim.environment_id === desired.environment_id &&
    claim.pr_number === desired.resources.pr_number &&
    claim.workflow_id === scope.workflowId &&
    claim.run_id === scope.runId &&
    claim.run_attempt === scope.runAttempt &&
    claim.workflow_sha === scope.workflowSha &&
    claim.head_sha === desired.version.head_sha &&
    approval.head_ref === desired.branch.head_ref;
}

/** One bounded output from a successful claim. Keep it on protected main. */
export function prepareBuildReceipt(claimed, kind) {
  try {
    if (!buildReceiptKinds.includes(kind) || !isPlainData(claimed)) return;
    const result = copyDataFields(claimed, ["state", "receipt"]);
    if (result?.state !== "claimed") return;
    const receipt = canonicalReceipt(result.receipt, kind);
    if (!receipt) return;
    const output = serializeEnvelope(kind, receipt);
    return boundedLine(output) ? output : undefined;
  } catch {
    return undefined;
  }
}

/** Decode afresh in both the build checkpoint and the publishing job. */
export function readBuildReceipt(output, scope) {
  try {
    if (!boundedLine(output) || !isPlainData(scope)) return;
    const expected = copyDataFields(scope, scopeKeys);
    if (!expected || !buildReceiptKinds.includes(expected.kind)) return;
    const envelope = JSON.parse(output);
    if (envelope?.schema !== buildReceiptSchema || envelope.kind !== expected.kind) return;
    const receipt = canonicalReceipt(envelope.receipt, expected.kind);
    // Exact bytes catch extra and duplicate keys, alternate escapes and spaces.
    if (!receipt || serializeEnvelope(expected.kind, receipt) !== output || !matchesScope(receipt, expected)) return;
    return deepFreeze(receipt);
  } catch {
    return undefined;
  }
}
