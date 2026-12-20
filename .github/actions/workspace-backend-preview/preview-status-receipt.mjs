// The storage boundary and the preview status receipt journal use the same
// canonical E2E status receipt. After a protected controller records an E2E
// status intent and observes the created `Workspace E2E` commit status in
// GitHub's history, it records the receipt: the PR, environment, branch and
// head, the deployment and runtime generation, the pre-POST status history
// digest, the intent's storage generation and canonical digest, and the
// created GitHub status ID, normalized status digest and observation time.
// The key names one environment, head and pre-POST status history digest
// beside its intent under a separate prefix.
import { types } from "node:util";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { previewStatusReceipts } from "./preview-status-history-scope.mjs";
import { deploymentPattern, isGitHubIdString, shaPattern } from "./target.mjs";

// A receipt is written once and never replaced; only
// `createPreviewStatusReceiptRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a posted body, a
// token, a customer or a URL.
export const previewStatusReceiptSchema = "workspace-preview-status-receipt/v1";
const receiptFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_ref",
  "head_sha",
  "deployment_id",
  "generation",
  "before_digest",
  "intent_generation",
  "intent_digest",
  "status_id",
  "status_digest",
  "observed_at",
]);
export const maxPreviewStatusReceiptBytes = 4 * 1024;

const isHexDigest = (value) => typeof value === "string" && hexDigestPattern.test(value);

/**
 * The object that holds the one E2E status receipt of an environment at one
 * head for one pre-POST commit status history, outside every other record and
 * Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha a full lowercase commit SHA
 * @param {string} beforeDigest the observed pre-POST status history: 64 lowercase hex characters
 */
export const previewStatusReceiptKey = previewStatusReceipts.key;

/** The environment, head and pre-POST status history digest of exactly a status receipt key, else `undefined`. */
export const parsePreviewStatusReceiptKey = previewStatusReceipts.parse;

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, head and pre-POST status history and, when the
 * scope names them, its branch, deployment and runtime generation.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, beforeDigest: string,
 *   headRef?: string, deploymentId?: string, generation?: string }} scope
 */
export const canonicalPreviewStatusReceipt = (entry, scope) => {
  if (types.isProxy(entry)) return undefined;
  const copy = canonicalFields(entry, receiptFields);
  if (
    !copy ||
    typeof scope?.repositoryId !== "string" ||
    typeof scope.prNumber !== "string" ||
    typeof scope.environmentId !== "string" ||
    typeof scope.headSha !== "string" ||
    !isHexDigest(scope.beforeDigest)
  ) {
    return undefined;
  }
  const valid =
    copy.schema === previewStatusReceiptSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    deploymentPattern.test(copy.deployment_id) &&
    (scope.deploymentId === undefined || copy.deployment_id === scope.deploymentId) &&
    isHexDigest(copy.generation) &&
    (scope.generation === undefined || copy.generation === scope.generation) &&
    copy.before_digest === scope.beforeDigest &&
    decimalPattern.test(copy.intent_generation) &&
    isHexDigest(copy.intent_digest) &&
    isGitHubIdString(copy.status_id) &&
    isHexDigest(copy.status_digest) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodePreviewStatusReceipt = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewStatusReceiptBytes, (entry) => canonicalPreviewStatusReceipt(entry, scope));
