// The storage boundary and the controller use the same canonical receipt.
// The key identifies a PR. The controller also pins its approved head.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalBytes, canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { shaPattern } from "./target.mjs";

// A drain receipt is written once and never replaced; only `createDrainRecord`
// may store one. The field order is the canonical byte order.
export const drainReceiptSchema = "workspace-preview-drain/v1";
const drainReceiptFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "approval_digest",
  "build_generation",
  "evidence_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "observed_at",
]);
export const maxDrainReceiptBytes = 4 * 1024;
const drainReceiptPrefix = "preview-drains/v1/";

/**
 * The object that holds one environment's drain receipt, beside the build
 * record and outside every Alchemy stack prefix.
 * @param {string} environmentId
 */
const drainKey = (prefix, environmentId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  return `${prefix}${environmentId}.json`;
};

export const drainReceiptKey = (environmentId) => drainKey(drainReceiptPrefix, environmentId);
export const drainConfirmationKey = (environmentId) => drainKey("preview-drain-confirmations/v1/", environmentId);

const matchesEnvironment = (copy, scope) =>
  copy.repository_id === scope.repositoryId && copy.pr_number === scope.prNumber &&
  copy.environment_id === scope.environmentId && shaPattern.test(copy.head_sha) &&
  (scope.headSha === undefined || copy.head_sha === scope.headSha);

/**
 * A copy of `receipt`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`.
 */
export const canonicalReceipt = (receipt, scope) => {
  const copy = canonicalFields(receipt, drainReceiptFields);
  if (!copy) return undefined;
  const valid =
    copy.schema === drainReceiptSchema &&
    matchesEnvironment(copy, scope) &&
    hexDigestPattern.test(copy.approval_digest) &&
    decimalPattern.test(copy.build_generation) &&
    hexDigestPattern.test(copy.evidence_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const receiptBytes = canonicalBytes;

export const decodeDrainReceipt = (bytes, scope) =>
  decodeCanonical(bytes, maxDrainReceiptBytes, (receipt) => canonicalReceipt(receipt, scope));

// A receipt records the first observation. This separate write is allowed
// only after the open controller verifies the observation again.
export const drainConfirmationSchema = "workspace-preview-drain-confirmation/v1";
const confirmationFields = Object.freeze([
  "schema", "repository_id", "pr_number", "environment_id", "head_sha",
  "receipt_generation", "receipt_digest", "observed_at",
]);

export const decodeDrainConfirmation = (bytes, scope) =>
  decodeCanonical(bytes, maxDrainReceiptBytes, (value) => {
    const copy = canonicalFields(value, confirmationFields);
    return copy && copy.schema === drainConfirmationSchema && matchesEnvironment(copy, scope) &&
      decimalPattern.test(copy.receipt_generation) && hexDigestPattern.test(copy.receipt_digest) &&
      isIsoInstant(copy.observed_at) ? copy : undefined;
  });
