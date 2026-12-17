// The storage boundary and the controller use the same canonical receipt.
// The key identifies a PR. The controller also pins its approved head.
import { Buffer } from "node:buffer";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { isObject, isUtcTimestamp, parseJson } from "./inventory-evidence.mjs";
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
export const drainReceiptKey = (environmentId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  return `${drainReceiptPrefix}${environmentId}.json`;
};

const hexDigestPattern = /^[0-9a-f]{64}$/;

const isIsoInstant = (value) => {
  const date = new Date(value);
  return isUtcTimestamp(value, { fractionalSeconds: true }) && date.toISOString() === value;
};

/**
 * A copy of `receipt`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`.
 */
export const canonicalReceipt = (receipt, scope) => {
  if (!isObject(receipt) || Object.getPrototypeOf(receipt) !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(receipt);
  if (keys.length !== drainReceiptFields.length || drainReceiptFields.some((field, index) => keys[index] !== field)) {
    return undefined;
  }
  const copy = {};
  for (const field of drainReceiptFields) {
    const descriptor = Object.getOwnPropertyDescriptor(receipt, field);
    if (!descriptor?.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
    copy[field] = descriptor.value;
  }
  const valid =
    copy.schema === drainReceiptSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && (scope.headSha === undefined || copy.head_sha === scope.headSha) &&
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

export const receiptBytes = (receipt) => new Uint8Array(Buffer.from(JSON.stringify(receipt)));

// Every byte matters. Text decoding alone would also accept a UTF-8 BOM.
export const decodeDrainReceipt = (bytes, scope) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxDrainReceiptBytes) return;
  const receipt = canonicalReceipt(parseJson(bytes, "malformed"), scope);
  if (receipt && Buffer.from(bytes).equals(receiptBytes(receipt))) return receipt;
};
