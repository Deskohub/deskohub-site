// The fixed sandbox bucket that holds every per-PR Alchemy stage and the
// controller's build records: how to create it, and whether it exists as such.
import { accessTokenPattern, hasExactKeys, isObject, isString, isUtcTimestamp } from "./inventory-evidence.mjs";
import { readProviderJson } from "./provider-read.mjs";
import {
  previewEnvironmentState,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const storageApi = "https://storage.googleapis.com/storage/v1";
const { bucket } = previewEnvironmentState;
const location = previewSandboxRegion.toUpperCase();
const bucketUrl = `${storageApi}/b/${encodeURIComponent(bucket)}`;
const isDecimal = (value) => typeof value === "string" && /^[0-9]{1,20}$/.test(value);

/**
 * A Cloud Storage JSON API `buckets.insert` (POST) for the state bucket:
 * one region, Standard, versioned, uniform access and public access
 * prevention from the start, and no grants, labels, objects or policies.
 * Describes the request only; the caller sends it.
 */
export const previewStateBucketCreation = () => ({
  url: `${storageApi}/b?${new URLSearchParams({ project: previewSandboxProject, projection: "noAcl" })}`,
  body: {
    name: bucket,
    location,
    storageClass: "STANDARD",
    versioning: { enabled: true },
    iamConfiguration: {
      uniformBucketLevelAccess: { enabled: true },
      publicAccessPrevention: "enforced",
    },
  },
});

const isEnabledFlag = (value) =>
  isObject(value) &&
  value.enabled === true &&
  Object.keys(value).every((key) => key === "enabled" || (key === "lockedTime" && isUtcTimestamp(value.lockedTime, { fractionalSeconds: true })));

const isEnforcedAccess = (value) =>
  isObject(value) &&
  Object.keys(value).every((key) => ["uniformBucketLevelAccess", "bucketPolicyOnly", "publicAccessPrevention"].includes(key)) &&
  isEnabledFlag(value.uniformBucketLevelAccess) &&
  (value.bucketPolicyOnly === undefined || isEnabledFlag(value.bucketPolicyOnly)) &&
  value.publicAccessPrevention === "enforced";

// Soft delete keeps deleted objects restorable for a while; it neither blocks
// deletion nor expires live objects.
const isSoftDelete = (value) =>
  isObject(value) &&
  Object.keys(value).every((key) => key === "retentionDurationSeconds" || key === "effectiveTime") &&
  isDecimal(value.retentionDurationSeconds) &&
  (value.effectiveTime === undefined || isUtcTimestamp(value.effectiveTime, { fractionalSeconds: true }));

/**
 * Every key Google returns for this bucket under `projection=noAcl`, and the
 * only value each may hold. Anything else, such as a retention policy, object
 * retention, an event-based hold, lifecycle rules, Autoclass, a customer key,
 * requester pays, labels, CORS or logging, is an unexpected policy.
 */
const expectedFields = {
  kind: (value) => value === "storage#bucket",
  selfLink: (value) => value === bucketUrl,
  id: (value) => value === bucket,
  name: (value) => value === bucket,
  projectNumber: (value) => value === previewSandboxProjectNumber,
  generation: isDecimal,
  metageneration: isDecimal,
  location: (value) => value === location,
  locationType: (value) => value === "region",
  storageClass: (value) => value === "STANDARD",
  etag: isString,
  timeCreated: (value) => isUtcTimestamp(value, { fractionalSeconds: true }),
  updated: (value) => isUtcTimestamp(value, { fractionalSeconds: true }),
  versioning: (value) => isObject(value) && hasExactKeys(value, ["enabled"]) && value.enabled === true,
  iamConfiguration: isEnforcedAccess,
  rpo: (value) => value === "DEFAULT",
  satisfiesPZS: (value) => typeof value === "boolean",
  satisfiesPZI: (value) => typeof value === "boolean",
  softDeletePolicy: isSoftDelete,
  hierarchicalNamespace: (value) => isObject(value) && hasExactKeys(value, ["enabled"]) && value.enabled === false,
  defaultEventBasedHold: (value) => value === false,
  billing: (value) => isObject(value) && hasExactKeys(value, ["requesterPays"]) && value.requesterPays === false,
  lifecycle: (value) => isObject(value) && hasExactKeys(value, ["rule"]) && Array.isArray(value.rule) && value.rule.length === 0,
};
const requiredFields = ["kind", "id", "name", "projectNumber", "location", "locationType", "storageClass", "versioning", "iamConfiguration"];

const isStateBucket = (body) =>
  isObject(body) &&
  requiredFields.every((key) => Object.hasOwn(body, key)) &&
  Object.entries(body).every(([key, value]) => Object.hasOwn(expectedFields, key) && expectedFields[key](value));

// Cloud Storage's own answer for a missing bucket. A bare or differently
// shaped 404, such as a proxy's, proves nothing.
const isMissingBucket = (body) => {
  if (!isObject(body) || !hasExactKeys(body, ["error"])) return false;
  const { error } = body;
  if (!isObject(error) || !hasExactKeys(error, ["code", "message", "errors"])) return false;
  if (error.code !== 404 || !isString(error.message) || !Array.isArray(error.errors) || error.errors.length !== 1) {
    return false;
  }
  const [detail] = error.errors;
  return (
    isObject(detail) &&
    hasExactKeys(detail, ["message", "domain", "reason"]) &&
    isString(detail.message) &&
    detail.domain === "global" &&
    detail.reason === "notFound"
  );
};

/**
 * What one metadata read of the state bucket shows. Never lists, creates or
 * writes anything:
 * - `"present"`: the bucket in the sandbox project, matching every setting
 *   of {@link previewStateBucketCreation} and holding no policy that could
 *   block stage cleanup or expire controller state.
 * - `"absent"`: Cloud Storage's own not-found answer for the bucket.
 * - `"unknown"`: any other answer, any failed read and any refused input.
 *   Never throws.
 */
export const observePreviewStateBucket = async (options) => {
  try {
    const { accessToken, request } = options ?? {};
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken) || typeof request !== "function") {
      return "unknown";
    }
    const { status, body } = await readProviderJson(
      request,
      accessToken,
      `${bucketUrl}?${new URLSearchParams({ projection: "noAcl" })}`,
      { reason: "state-bucket-unreadable" }
    );
    if (status === 200) return isStateBucket(body) ? "present" : "unknown";
    if (status === 404) return isMissingBucket(body) ? "absent" : "unknown";
    return "unknown";
  } catch {
    return "unknown";
  }
};
