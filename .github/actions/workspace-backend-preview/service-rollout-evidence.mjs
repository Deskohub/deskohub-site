// State and live checks use the same service identity before, during and
// after a rollout. The caller still determines which services survive.
import { resourceEtagPattern, uidPattern } from "./cloud-run-resources.mjs";
import { generationPattern } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import {
  accountUniqueIdPattern, copyDataFields, databaseEndpointPattern, digestPattern, hasExactKeys, hexDigestPattern, isObject, isString, isUtcTimestamp,
} from "./inventory-evidence.mjs";
import { previewStageReader } from "./preview-state.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";
import { branchIdPattern, deploymentPattern } from "./target.mjs";

// Service policy changes must never be treated as a new deployment.
// Retain the service identity independently from the direct policy etag.
export function servicePin(value, service) {
  const { service_uid: uid, service_create_time: createTime, service_generation: generation } = value;
  const { etag, observedGeneration } = service;
  if (isString(uid) && uidPattern.test(uid) && isUtcTimestamp(createTime, { fractionalSeconds: true }) &&
      generation === observedGeneration && isString(etag) && resourceEtagPattern.test(etag)) {
    return { uid, createTime, generation, etag };
  }
}

const readerKeys = ["desired", "accessToken", "request"];

/** Exactly the reader options, copied without invoking accessors. */
export const serviceReader = (options) => {
  const keys = isObject(options) && Object.hasOwn(options, "now") ? [...readerKeys, "now"] : readerKeys;
  const copy = copyDataFields(options, keys);
  return copy ? previewStageReader(copy) : undefined;
};

// All observers, including closure and reopening, compare exactly the
// approved revision pins at the same rollout boundary.
export const expectedServicesAt = (target, history, through) => {
  const { rollout, writerEndpoint, callbackOriginDigest } = target.expected;
  return { through, history, rollout, writerEndpoint, callbackOriginDigest };
};

/**
 * The approved rollout and writer the services must still be bound to, read
 * once in `copyRolloutHistory`'s record shape, or undefined.
 */
export const bindingOf = (desired, expected) => {
  if (!isObject(expected)) return;
  const { rollout, writerEndpoint } = expected;
  if (!isObject(rollout)) return;
  const binding = {
    head_sha: rollout.head_sha,
    deployment_id: rollout.deployment_id,
    image_digest: rollout.image_digest,
    database_branch_id: rollout.database_branch_id,
    writer_endpoint: writerEndpoint,
    callback_origin_digest: expected.callbackOriginDigest,
  };
  const valid = rollout.environment_id === desired.environment_id &&
    binding.head_sha === desired.version.head_sha &&
    isString(binding.deployment_id) && deploymentPattern.test(binding.deployment_id) &&
    isString(binding.database_branch_id) && branchIdPattern.test(binding.database_branch_id) &&
    isString(binding.image_digest) && digestPattern.test(binding.image_digest) &&
    rollout.image === `${desired.resources.image_repository}@${binding.image_digest}` &&
    isString(binding.callback_origin_digest) && hexDigestPattern.test(binding.callback_origin_digest) &&
    isString(binding.writer_endpoint) && databaseEndpointPattern.test(binding.writer_endpoint);
  return valid ? binding : undefined;
};

/**
 * The earlier heads an in-place update keeps, oldest first, or undefined:
 * `expected.history` as an own data field that `copyRolloutHistory` accepts
 * for the desired head, every head on the binding's branch and writer, and
 * no head sharing the binding's deployment.
 */
export const historyOf = (desired, expected, binding) => {
  const field = Object.getOwnPropertyDescriptor(expected, "history");
  if (!field?.enumerable || !Object.hasOwn(field, "value")) return;
  const heads = copyRolloutHistory(field.value, desired.version.head_sha);
  if (
    !heads ||
    heads.some(head => head.deployment_id === binding.deployment_id ||
      head.callback_origin_digest === binding.callback_origin_digest) ||
    heads[0].database_branch_id !== binding.database_branch_id ||
    heads[0].writer_endpoint !== binding.writer_endpoint
  ) return;
  return heads;
};

/** Exactly the accounts still present, each with a generation and unique ID. */
export const validAccounts = (accounts, roles) =>
  isObject(accounts) && hasExactKeys(accounts, roles) && roles.every((role) => {
    const account = accounts[role];
    return isObject(account) && hasExactKeys(account, ["generation", "uniqueId"]) &&
      isString(account.generation) && generationPattern.test(account.generation) &&
      isString(account.uniqueId) && accountUniqueIdPattern.test(account.uniqueId);
  });

/** A revision reference names exactly `revision` of this service. */
const namesRevision = (reference, desired, serviceName, revision) => {
  const { project, region } = desired.resources;
  return reference === revision ||
    reference === `projects/${project}/locations/${region}/services/${serviceName}/revisions/${revision}`;
};

// A ready traffic status alone can hide a second tag or a requested
// change that Cloud Run has yet to reconcile. Check both versions.
export const routesOnly = (routes, desired, serviceName, tag) =>
  Array.isArray(routes) && routes.length === 1 && isObject(routes[0]) &&
  routes[0].type === "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION" &&
  routes[0].tag === tag && routes[0].percent === 100 &&
  namesRevision(routes[0].revision, desired, serviceName, `${serviceName}-${tag}`);
