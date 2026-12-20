// Only the first-write path may use a zero precondition. A missing live
// object is insufficient: noncurrent and soft-deleted versions count too.
import { Buffer } from "node:buffer";
import {
  previewEnvironmentId,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordBytes, approvalRecordKey, maxApprovalRecordBytes } from "./approval-record.mjs";
import { approvalReleaseKey, decodeApprovalRelease, maxApprovalReleaseBytes } from "./approval-release-record.mjs";
import { buildRecordFor, buildRecordKey, checkRecordBucket, decimalPattern, maxBuildRecordBytes, maxMetadataBytes, readClaim, storageRequest } from "./build-record.mjs";
import { fail, isObject, parseJson, readBounded, refuse } from "./inventory-evidence.mjs";
import { decodeDrainConfirmation, decodeDrainReceipt, drainConfirmationKey, drainReceiptKey, maxDrainConfirmationBytes, maxDrainReceiptBytes } from "./drain-record.mjs";
import {
  decodeDeploymentConfirmation,
  maxDeploymentConfirmationBytes,
  parseDeploymentConfirmationKey,
} from "./deployment-confirmation-record.mjs";
import { decodeDeploymentBinding, maxDeploymentBindingBytes, parseDeploymentBindingKey } from "./deployment-binding-record.mjs";
import { decodeDeploymentRequest, maxDeploymentRequestBytes, parseDeploymentRequestKey } from "./deployment-request-record.mjs";
import {
  decodeDeploymentPlan,
  decodeDeploymentRemoval,
  maxDeploymentPlanBytes,
  maxDeploymentRemovalBytes,
  parseDeploymentPlanKey,
  parseDeploymentRemovalKey,
} from "./deployment-retirement-record.mjs";
import { validRecordSource } from "./immutable-record.mjs";
import { decodePreviewChange, maxPreviewChangeBytes, parsePreviewChangeKey } from "./preview-change-record.mjs";
import { decodePreviewMigration, maxPreviewMigrationBytes, parsePreviewMigrationKey } from "./preview-migration-record.mjs";
import { decodePreviewDispatch, maxPreviewDispatchBytes, parsePreviewDispatchKey } from "./preview-dispatch-record.mjs";
import { decodePreviewRunStart, maxPreviewRunStartBytes, parsePreviewRunStartKey } from "./preview-run-start-record.mjs";
import { decodePreviewStatus, maxPreviewStatusBytes, parsePreviewStatusKey } from "./preview-status-record.mjs";
import {
  decodePreviewStatusReceipt,
  maxPreviewStatusReceiptBytes,
  parsePreviewStatusReceiptKey,
} from "./preview-status-receipt.mjs";
import { decodeQueueRemoval, maxQueueRemovalBytes, parseQueueRemovalKey } from "./queue-removal-record.mjs";
import { decodeRetirement, maxRetirementBytes, parseRetirementKey } from "./retirement-record.mjs";
import { decodeRolloutProgress, maxRolloutProgressBytes, parseRolloutProgressKey } from "./rollout-progress-record.mjs";
import { isUnused, readHistories, recordPrNumber } from "./record-storage-history.mjs";
import { repositoryId } from "./target.mjs";

const uploadApi = "https://storage.googleapis.com/upload/storage/v1";

/**
 * One conditional media upload of JSON bytes to `scope`, only while the
 * object's live generation is `precondition` (`"0"`: no live object).
 * Resolves to the new generation the response names.
 */
const uploadRecord = async (request, accessToken, scope, precondition, bytes) => {
  const url = `${uploadApi}/b/${encodeURIComponent(scope.bucket)}/o?${new URLSearchParams({
    uploadType: "media",
    name: scope.key,
    ifGenerationMatch: precondition,
    fields: "bucket,name,generation",
  })}`;
  const response = await storageRequest(request, accessToken, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: bytes,
    reason: "write-unconfirmed",
  });
  if (response.status === 412) {
    // The precondition failed: this request changed nothing.
    await response.body?.cancel().catch(() => {});
    fail("write-conflict");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("write-unconfirmed");
  }
  const metadata = parseJson(await readBounded(response, maxMetadataBytes, "write-unconfirmed"), "write-unconfirmed");
  if (
    !isObject(metadata) ||
    metadata.bucket !== scope.bucket ||
    metadata.name !== scope.key ||
    typeof metadata.generation !== "string" ||
    !decimalPattern.test(metadata.generation) ||
    metadata.generation === precondition
  ) {
    fail("write-unconfirmed");
  }
  return metadata.generation;
};

/** Uploads verified JSON bytes over the live `generation`; resolves to the new generation. */
export const replaceStoredRecord = async (request, accessToken, scope, generation, bytes) => {
  // Check and use one snapshot. This path can never update an immutable record.
  const { bucket, key } = scope;
  if (bucket !== previewEnvironmentState.bucket || !recordTarget(key) ||
      typeof generation !== "string" || !decimalPattern.test(generation)) fail("invalid-scope");
  return uploadRecord(request, accessToken, { bucket, key }, generation, bytes);
};

const bucket = previewEnvironmentState.bucket;

/** The PR scope `key` names under `keyFor`, only for this repository. */
const environmentScope = (key, keyFor) => {
  const prNumber = typeof key === "string" && /-([1-9][0-9]{0,8})\.json$/.exec(key)?.[1];
  if (!prNumber) return undefined;
  const environmentId = previewEnvironmentId({ repositoryId, prNumber });
  if (key !== keyFor(environmentId)) return undefined;
  return { repositoryId: String(repositoryId), prNumber, environmentId };
};

const recordTarget = (key) => {
  if (key === approvalRecordKey) return { limit: maxApprovalRecordBytes };
  const scope = environmentScope(key, buildRecordKey);
  return scope && { limit: maxBuildRecordBytes, scope };
};

export { validRecordSource };

/**
 * Whether Cloud Storage positively reports no live, noncurrent or
 * soft-deleted generation of a qualifying `key`. Resolves to `false` on any
 * doubt; never throws.
 * @param {{ key: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const unusedRecordKey = async (input) => {
  try {
    const { key, accessToken, request } = input;
    if (!recordTarget(key) || !validRecordSource({ accessToken, request })) return false;
    return isUnused(await readHistories(request, accessToken, key));
  } catch {
    return false;
  }
};

// Even a direct call cannot seed an approval, claim a build or change the
// binding. The two domain writers additionally verify their own authority.
const snapshotBytes = (bytes, { limit, scope }) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > limit) return undefined;
  const copy = new Uint8Array(bytes);
  try {
    const record = parseJson(copy, "malformed");
    if (!isObject(record)) return undefined;
    if (scope && (typeof record.workflow_id !== "string" || !decimalPattern.test(record.workflow_id) ||
        readClaim(record, scope, record.workflow_id) !== null)) return undefined;
    const canonical = scope ? JSON.stringify(buildRecordFor(record, false)) : approvalRecordBytes([]);
    return Buffer.from(canonical).equals(copy) ? copy : undefined;
  } catch {
    return undefined;
  }
};

export const authorizeRecordWrite = async (authorize) => {
  try {
    return (await authorize()) === true;
  } catch {
    return false;
  }
};

/**
 * Stores the `snapshot` as the first generation of an unused `key`. The
 * caller has already restricted `key` and copied the bytes.
 * Reasons: `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`.
 */
const createOnce = async ({ key, accessToken, request, authorize }, snapshot, checkProject) => {
  if (!snapshot || !validRecordSource({ accessToken, request }) || typeof authorize !== "function") {
    return refuse("invalid-input");
  }

  try {
    if (!isUnused(await readHistories(request, accessToken, key))) return refuse("history-present");
    if (checkProject) await checkRecordBucket(request, accessToken, bucket);
  } catch (error) {
    return refuse(error?.reason === "history-present" ? "history-present" : "unverified");
  }

  if (!(await authorizeRecordWrite(authorize))) return refuse("unauthorized");

  let generation;
  try {
    generation = await uploadRecord(request, accessToken, { bucket, key }, "0", snapshot);
  } catch (error) {
    return refuse(error?.reason === "write-conflict" ? "write-conflict" : "write-unconfirmed");
  }

  // The upload's answer alone does not prove a first write: the history must
  // hold exactly that generation and nothing soft-deleted.
  try {
    const { stored, softDeleted } = await readHistories(request, accessToken, key);
    if (stored.length !== 1 || stored[0] !== generation || softDeleted.length !== 0) {
      return refuse("write-unconfirmed");
    }
  } catch {
    return refuse("write-unconfirmed");
  }
  return { state: "created", generation };
};

/**
 * Stores `bytes` as the first generation of a qualifying, unused `key`.
 * Reasons: `invalid-input`, `unverified`, `history-present`, `unauthorized`,
 * `write-conflict`, `write-unconfirmed`. Never throws.
 * @param {{ key: unknown, accessToken: unknown, request: unknown,
 *   authorize: unknown, bytes: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
const create = async (input) => {
  const { key, accessToken, request, authorize, bytes } = isObject(input) ? input : {};
  // Copy before the first await, so a caller cannot change what is written.
  const target = recordTarget(key);
  return createOnce({ key, accessToken, request, authorize }, target && snapshotBytes(bytes, target));
};

export const createInitialRecord = (input) =>
  create(input).catch(() => refuse("invalid-input"));

/** The PR scope and the rest of a parsed write-once key, only for this repository. */
const parsedScope = (parsed) => {
  const prNumber = recordPrNumber(parsed?.environmentId);
  if (!prNumber) return undefined;
  return { repositoryId: String(repositoryId), prNumber, ...parsed };
};

// The only write-once kinds. Each names its own keys and its own canonical
// decoder; none reaches another's keys, and no caller supplies either.
const drainTarget = Object.freeze({
  scopeOf: (key) => environmentScope(key, drainReceiptKey),
  limit: maxDrainReceiptBytes,
  decode: decodeDrainReceipt,
});
const confirmationTarget = Object.freeze({
  scopeOf: (key) => environmentScope(key, drainConfirmationKey),
  limit: maxDrainConfirmationBytes,
  decode: decodeDrainConfirmation,
});

const approvalReleaseTarget = Object.freeze({
  scopeOf: (key) => environmentScope(key, approvalReleaseKey),
  limit: maxApprovalReleaseBytes,
  decode: decodeApprovalRelease,
});

const queueRemovalTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseQueueRemovalKey(key)),
  limit: maxQueueRemovalBytes,
  decode: decodeQueueRemoval,
});
const retirementTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseRetirementKey(key)),
  limit: maxRetirementBytes,
  decode: decodeRetirement,
});
// A preview change binds its incoming head through the key itself, so even a
// direct call stores only a change to the head its key names.
const previewChangeTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewChangeKey(key)),
  limit: maxPreviewChangeBytes,
  decode: decodePreviewChange,
});
// Rollout progress binds its incoming head and step through the key itself,
// so even a direct call stores only progress of the step its key names.
const rolloutProgressTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseRolloutProgressKey(key)),
  limit: maxRolloutProgressBytes,
  decode: decodeRolloutProgress,
});
// A deployment request binds its requested head through the key itself, so
// even a direct call stores only a request for the head its key names.
const deploymentRequestTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseDeploymentRequestKey(key)),
  limit: maxDeploymentRequestBytes,
  decode: decodeDeploymentRequest,
});
// A deployment confirmation binds its requested head through the key itself,
// so even a direct call stores only a confirmation for the head its key names.
const deploymentConfirmationTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseDeploymentConfirmationKey(key)),
  limit: maxDeploymentConfirmationBytes,
  decode: decodeDeploymentConfirmation,
});
// An E2E dispatch intent binds its PR, head, runtime generation and observed
// history through the key itself, so even a direct call stores only an intent
// for the history its key names.
const previewDispatchTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewDispatchKey(key)),
  limit: maxPreviewDispatchBytes,
  decode: decodePreviewDispatch,
});
// An E2E run start binds its PR, head, runtime generation and run through the
// key itself, so even a direct call stores only a start of the run its key
// names.
const previewRunStartTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewRunStartKey(key)),
  limit: maxPreviewRunStartBytes,
  decode: decodePreviewRunStart,
});
// An E2E status intent binds its PR, head and pre-POST commit status history
// through the key itself, so even a direct call stores only an intent for the
// status history its key names.
const previewStatusTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewStatusKey(key)),
  limit: maxPreviewStatusBytes,
  decode: decodePreviewStatus,
});
// An E2E status receipt binds its PR, head and pre-POST commit status history
// through the key itself, so even a direct call stores only a receipt for the
// status history its key names.
const previewStatusReceiptTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewStatusReceiptKey(key)),
  limit: maxPreviewStatusReceiptBytes,
  decode: decodePreviewStatusReceipt,
});
// A migration record binds its head and phase through the key itself, so even
// a direct call stores only a record of the phase its key names.
const previewMigrationTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parsePreviewMigrationKey(key)),
  limit: maxPreviewMigrationBytes,
  decode: decodePreviewMigration,
});
// A runtime binding record binds its head and phase through the key itself,
// so even a direct call stores only a record of the phase its key names.
const deploymentBindingTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseDeploymentBindingKey(key)),
  limit: maxDeploymentBindingBytes,
  decode: decodeDeploymentBinding,
});
const deploymentPlanTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseDeploymentPlanKey(key)),
  limit: maxDeploymentPlanBytes,
  decode: decodeDeploymentPlan,
});
const deploymentRemovalTarget = Object.freeze({
  scopeOf: (key) => parsedScope(parseDeploymentRemovalKey(key)),
  limit: maxDeploymentRemovalBytes,
  decode: decodeDeploymentRemoval,
});

// Copy before the first await and reject even a direct, noncanonical write.
const snapshotImmutableBytes = (bytes, target, scope) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > target.limit) return undefined;
  const copy = new Uint8Array(bytes);
  return target.decode(copy, scope) ? copy : undefined;
};

const createImmutable = async (target, input) => {
  const { key, accessToken, request, authorize, bytes } = isObject(input) ? input : {};
  // Copy before the first await, so a caller cannot change what is written.
  const scope = target.scopeOf(key);
  return createOnce({ key, accessToken, request, authorize }, scope && snapshotImmutableBytes(bytes, target, scope), true);
};

/** Both histories of a write-once `key` of `target`. Fails with a fixed reason on any doubt. */
const readImmutableHistory = async (target, { key, accessToken, request }) => {
  if (!target.scopeOf(key) || !validRecordSource({ accessToken, request })) fail("invalid-input");
  return readHistories(request, accessToken, key);
};

/**
 * Stores a canonical drain receipt as the first and only generation of its
 * unused key, with the same guards and reasons as `createInitialRecord`.
 * Never retries and never throws.
 */
export const createDrainRecord = (input) =>
  createImmutable(drainTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a drain receipt key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDrainHistory = (input) => readImmutableHistory(drainTarget, isObject(input) ? input : {});

export const createDrainConfirmation = (input) =>
  createImmutable(confirmationTarget, input).catch(() => refuse("invalid-input"));

export const readConfirmationHistory = (input) =>
  readImmutableHistory(confirmationTarget, isObject(input) ? input : {});

/**
 * Stores a canonical queue removal intent as the first and only generation of
 * its unused key, with the same guards and reasons as `createDrainRecord`.
 * Never retries and never throws.
 */
export const createQueueRemovalRecord = (input) =>
  createImmutable(queueRemovalTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a queue removal key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readQueueRemovalHistory = (input) =>
  readImmutableHistory(queueRemovalTarget, isObject(input) ? input : {});

/**
 * Stores a canonical retirement intent or completion as the first and only
 * generation of its unused key, with the same guards and reasons as
 * `createDrainRecord`. Never retries and never throws.
 */
export const createRetirementRecord = (input) =>
  createImmutable(retirementTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a retirement key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readRetirementHistory = (input) =>
  readImmutableHistory(retirementTarget, isObject(input) ? input : {});

/**
 * Stores a canonical deployment retirement plan as the first and only
 * generation of its unused key, with the same guards and reasons as
 * `createDrainRecord`. Never retries and never throws.
 */
export const createDeploymentPlanRecord = (input) =>
  createImmutable(deploymentPlanTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a deployment plan key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDeploymentPlanHistory = (input) =>
  readImmutableHistory(deploymentPlanTarget, isObject(input) ? input : {});

/**
 * Stores a canonical deployment removal intent as the first and only
 * generation of its unused key, with the same guards and reasons as
 * `createDrainRecord`. Never retries and never throws.
 */
export const createDeploymentRemovalRecord = (input) =>
  createImmutable(deploymentRemovalTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a deployment removal key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDeploymentRemovalHistory = (input) =>
  readImmutableHistory(deploymentRemovalTarget, isObject(input) ? input : {});

/**
 * Stores a canonical approval release as the first and only generation of its
 * unused key, with the same guards and reasons as `createDrainRecord`. Never
 * retries and never throws; never reaches the approval ledger.
 */
export const createApprovalReleaseRecord = (input) =>
  createImmutable(approvalReleaseTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of an approval release key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readApprovalReleaseHistory = (input) =>
  readImmutableHistory(approvalReleaseTarget, isObject(input) ? input : {});

/**
 * Stores a canonical preview change as the first and only generation of its
 * unused key, with the same guards and reasons as `createDrainRecord`. The
 * change must name the incoming head its key names. Never retries and never
 * throws; never reaches the approval ledger or any other record.
 */
export const createPreviewChangeRecord = (input) =>
  createImmutable(previewChangeTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a preview change key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewChangeHistory = (input) =>
  readImmutableHistory(previewChangeTarget, isObject(input) ? input : {});

/**
 * Stores a canonical rollout progress record as the first and only generation
 * of its unused key, with the same guards and reasons as `createDrainRecord`.
 * The record must name the incoming head and step its key names. Never
 * retries and never throws; never reaches the approval ledger or any other
 * record.
 */
export const createRolloutProgressRecord = (input) =>
  createImmutable(rolloutProgressTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a rollout progress key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readRolloutProgressHistory = (input) =>
  readImmutableHistory(rolloutProgressTarget, isObject(input) ? input : {});

/**
 * Stores a canonical deployment request as the first and only generation of
 * its unused key, with the same guards and reasons as `createDrainRecord`. The
 * request must name the head its key names. Never retries and never throws;
 * never reaches the approval ledger or any other record.
 */
export const createDeploymentRequestRecord = (input) =>
  createImmutable(deploymentRequestTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a deployment request key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDeploymentRequestHistory = (input) =>
  readImmutableHistory(deploymentRequestTarget, isObject(input) ? input : {});

/**
 * Stores a canonical deployment confirmation as the first and only generation
 * of its unused key, with the same guards and reasons as `createDrainRecord`.
 * The confirmation must name the head its key names. Never retries and never
 * throws; never reaches the approval ledger, the deployment request or any
 * other record.
 */
export const createDeploymentConfirmationRecord = (input) =>
  createImmutable(deploymentConfirmationTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a deployment confirmation key: every stored generation,
 * then every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDeploymentConfirmationHistory = (input) =>
  readImmutableHistory(deploymentConfirmationTarget, isObject(input) ? input : {});

/**
 * Stores a canonical E2E dispatch intent as the first and only generation of
 * its unused key, with the same guards and reasons as `createDrainRecord`.
 * The intent must name the PR, head, runtime generation and history its key
 * names. Never retries and never throws; never reaches the approval ledger or
 * any other record.
 */
export const createPreviewDispatchRecord = (input) =>
  createImmutable(previewDispatchTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of an E2E dispatch intent key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewDispatchHistory = (input) =>
  readImmutableHistory(previewDispatchTarget, isObject(input) ? input : {});

/**
 * Stores a canonical E2E run start as the first and only generation of its
 * unused key, with the same guards and reasons as `createDrainRecord`. The
 * start must name the PR, head, runtime generation and run its key names.
 * Never retries and never throws; never reaches the approval ledger or any
 * other record.
 */
export const createPreviewRunStartRecord = (input) =>
  createImmutable(previewRunStartTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of an E2E run start key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewRunStartHistory = (input) =>
  readImmutableHistory(previewRunStartTarget, isObject(input) ? input : {});

/**
 * Stores a canonical E2E status intent as the first and only generation of its
 * unused key, with the same guards and reasons as `createDrainRecord`. The
 * intent must name the PR, head and pre-POST status history its key names.
 * Never retries and never throws; never reaches the approval ledger or any
 * other record.
 */
export const createPreviewStatusRecord = (input) =>
  createImmutable(previewStatusTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of an E2E status intent key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewStatusHistory = (input) =>
  readImmutableHistory(previewStatusTarget, isObject(input) ? input : {});

/**
 * Stores a canonical E2E status receipt as the first and only generation of
 * its unused key, with the same guards and reasons as `createDrainRecord`. The
 * receipt must name the PR, head and pre-POST status history its key names.
 * Never retries and never throws; never reaches the approval ledger, the
 * status intent or any other record.
 */
export const createPreviewStatusReceiptRecord = (input) =>
  createImmutable(previewStatusReceiptTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of an E2E status receipt key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewStatusReceiptHistory = (input) =>
  readImmutableHistory(previewStatusReceiptTarget, isObject(input) ? input : {});

/**
 * Stores a canonical migration intent or confirmation as the first and only
 * generation of its unused key, with the same guards and reasons as
 * `createDrainRecord`. The record must name the head and phase its key names.
 * Never retries and never throws; never reaches the approval ledger or any
 * other record.
 */
export const createPreviewMigrationRecord = (input) =>
  createImmutable(previewMigrationTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a migration key: every stored generation, then every
 * soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readPreviewMigrationHistory = (input) =>
  readImmutableHistory(previewMigrationTarget, isObject(input) ? input : {});

/**
 * Stores a canonical runtime binding intent or confirmation as the first and
 * only generation of its unused key, with the same guards and reasons as
 * `createDrainRecord`. The record must name the head and phase its key names.
 * Never retries and never throws; never reaches the approval ledger or any
 * other record.
 */
export const createDeploymentBindingRecord = (input) =>
  createImmutable(deploymentBindingTarget, input).catch(() => refuse("invalid-input"));

/**
 * Both histories of a runtime binding key: every stored generation, then
 * every soft-deleted one. Fails with a fixed reason on any doubt.
 */
export const readDeploymentBindingHistory = (input) =>
  readImmutableHistory(deploymentBindingTarget, isObject(input) ? input : {});
