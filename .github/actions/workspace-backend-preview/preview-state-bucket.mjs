// The fixed sandbox bucket that holds every per-PR Alchemy stage and the
// controller's build records: how to create it, and whether it exists as such.
//
// Creation adds no grants, but Cloud Storage can give a new bucket default
// convenience bindings for the project's owners, editors and viewers. A
// present bucket must also show a direct IAM policy holding nothing more. This
// is a bootstrap check of the bucket's own policy, not effective access:
// project, folder and organization grants and deny policies are out of scope.
import { accessTokenPattern, iamPolicyEtagPattern, hasExactKeys, isObject, isString, isUtcTimestamp } from "./inventory-evidence.mjs";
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
const iamUrl = `${bucketUrl}/iam?${new URLSearchParams({ optionsRequestedPolicyVersion: "3" })}`;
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
  // Google can return the global JSON API hostname here. Never follow it.
  selfLink: (value) => value === bucketUrl || value === `https://www.googleapis.com/storage/v1/b/${bucket}`,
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

// The only direct bindings a clean bucket may carry: Cloud Storage's default
// convenience grants for the sandbox project's own basic roles.
const projectOwners = [`projectOwner:${previewSandboxProject}`, `projectEditor:${previewSandboxProject}`];
const projectViewers = [`projectViewer:${previewSandboxProject}`];
const defaultMembers = {
  "roles/storage.legacyBucketOwner": projectOwners,
  "roles/storage.legacyObjectOwner": projectOwners,
  "roles/storage.legacyBucketReader": projectViewers,
  "roles/storage.legacyObjectReader": projectViewers,
};
const policyFields = ["kind", "resourceId", "version", "etag", "bindings"];

// A binding is clean only as an unconditional default role whose members are
// all among that role's default convenience principals.
const isDefaultBinding = (binding) =>
  isObject(binding) &&
  hasExactKeys(binding, ["role", "members"]) &&
  isString(binding.role) &&
  Object.hasOwn(defaultMembers, binding.role) &&
  Array.isArray(binding.members) &&
  binding.members.length > 0 &&
  binding.members.every((member) => defaultMembers[binding.role].includes(member));

/**
 * Whether Google's answer is the bucket's whole IAM policy and holds no
 * binding beyond the defaults. Google omits `bindings` when there are none.
 */
const isCleanPolicy = (policy) =>
  isObject(policy) &&
  Object.keys(policy).every((key) => policyFields.includes(key)) &&
  (policy.kind === undefined || policy.kind === "storage#policy") &&
  (policy.resourceId === undefined || policy.resourceId === `projects/_/buckets/${bucket}`) &&
  (policy.version === 1 || policy.version === 3) &&
  isString(policy.etag) &&
  iamPolicyEtagPattern.test(policy.etag) &&
  (policy.bindings === undefined || (Array.isArray(policy.bindings) && policy.bindings.every(isDefaultBinding)));

/**
 * What a metadata read of the state bucket and, only for a matching bucket,
 * one read of its IAM policy show. Never lists, creates, writes or changes
 * IAM:
 * - `"present"`: the bucket in the sandbox project, matching every setting
 *   of {@link previewStateBucketCreation}, holding no policy that could
 *   block stage cleanup or expire controller state, and with a direct IAM
 *   policy of at most the default convenience bindings.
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
    if (status === 200) {
      if (!isStateBucket(body)) return "unknown";
      const policy = await readProviderJson(request, accessToken, iamUrl, { reason: "state-bucket-unreadable" });
      return policy.status === 200 && isCleanPolicy(policy.body) ? "present" : "unknown";
    }
    if (status === 404) return isMissingBucket(body) ? "absent" : "unknown";
    return "unknown";
  } catch {
    return "unknown";
  }
};
