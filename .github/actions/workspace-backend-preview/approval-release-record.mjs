// The storage boundary and the controller use the same canonical approval
// release. Just before a closed PR's row is removed from the shared approval
// ledger, the controller preserves the exact nonsecret approval it removes and
// the digest of the cleanup proof behind that removal, so a later operator can
// verify the outcome of an ambiguous ledger write without replaying it. The
// key identifies the PR's environment; the controller also pins its approved
// head. A release concludes nothing: only a later independent operation with
// fresh authority and a fresh read of every provider can conclude cleanup.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
// Without fractional seconds this is a whole-second UTC instant, as GitHub reports.
import { isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { shaPattern } from "./target.mjs";

// A release is written once and never replaced; only
// `createApprovalReleaseRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL.
export const approvalReleaseSchema = "workspace-preview-approval-release/v1";
const releaseFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "head_ref",
  "vercel_deployment_id",
  "neon_project_id",
  "neon_branch_id",
  "approval_generation",
  "build_generation",
  "cloud_generation",
  "plan_generation",
  "cleanup_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "closed_at",
  "observed_at",
]);
export const maxApprovalReleaseBytes = 4 * 1024;
const releasePrefix = "preview-approval-releases/v1/";

/**
 * The object that holds one environment's approval release, outside every
 * other record and Alchemy stack prefix.
 * @param {string} environmentId
 */
export const approvalReleaseKey = (environmentId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  return `${releasePrefix}${environmentId}.json`;
};

/** The environment ID of exactly an approval release key, else `undefined`. */
export const parseApprovalReleaseKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(releasePrefix) || !key.endsWith(".json")) return undefined;
  const environmentId = key.slice(releasePrefix.length, -".json".length);
  if (!environmentIdPattern.test(environmentId) || approvalReleaseKey(environmentId) !== key) return undefined;
  return { environmentId };
};

/** Whether the release's seven approval fields are exactly a row the approval reader accepts. */
const isExactApproval = (copy) => {
  const row = exactApprovalRow(Object.fromEntries(approvalKeys.map((field) => [field, copy[field]])));
  return row !== undefined && approvalKeys.every((field) => row[field] === copy[field]);
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`, whose
 * approval is one the approval reader accepts for this repository.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string, headSha?: string }} scope
 */
export const canonicalApprovalRelease = (entry, scope) => {
  const copy = canonicalFields(entry, releaseFields);
  const valid =
    copy &&
    copy.schema === approvalReleaseSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && (scope.headSha === undefined || copy.head_sha === scope.headSha) &&
    isExactApproval(copy) &&
    decimalPattern.test(copy.approval_generation) &&
    decimalPattern.test(copy.build_generation) &&
    decimalPattern.test(copy.cloud_generation) &&
    decimalPattern.test(copy.plan_generation) &&
    hexDigestPattern.test(copy.cleanup_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isUtcTimestamp(copy.closed_at) &&
    isIsoInstant(copy.observed_at) &&
    Date.parse(copy.observed_at) >= Date.parse(copy.closed_at);
  return valid ? copy : undefined;
};

export const decodeApprovalRelease = (bytes, scope) =>
  decodeCanonical(bytes, maxApprovalReleaseBytes, (entry) => canonicalApprovalRelease(entry, scope));
