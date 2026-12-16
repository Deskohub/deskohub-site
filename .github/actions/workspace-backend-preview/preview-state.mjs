// Shared, generation-pinned reads of the per-PR Alchemy stage.
import { fail, isObject, isString } from "./inventory-evidence.mjs";
import { readProviderJson } from "./provider-read.mjs";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const storageApi = "https://storage.googleapis.com/storage/v1";

export const previewStateKey = (environmentId, logicalId) =>
  `${previewEnvironmentState.stack}/${environmentId}/${logicalId}.json`;

const generationPattern = /^[1-9][0-9]{0,19}$/;
const interruptedStatuses = new Set(["creating", "updating", "deleting", "replacing", "replaced"]);
const settledStatuses = new Set(["created", "updated"]);
const migratedLease = "migrated:dynamodb";

/**
 * The generation of the one object named `key`, or `undefined` when a
 * successful listing of the bucket shows none. A missing or unreadable
 * bucket never reads as an absent object.
 */
export const listGeneration = async (request, accessToken, bucket, key) => {
  const query = new URLSearchParams({
    prefix: key,
    maxResults: "10",
    fields: "items(name,generation),nextPageToken",
  });
  const { status, body } = await readProviderJson(
    request,
    accessToken,
    `${storageApi}/b/${encodeURIComponent(bucket)}/o?${query}`,
    { reason: "state-unreadable" }
  );
  if (status !== 200 || !isObject(body) || body.nextPageToken !== undefined) {
    return fail("state-unreadable");
  }
  const { items = [] } = body;
  if (!Array.isArray(items) || !items.every((item) => isObject(item) && isString(item.name))) {
    return fail("state-unreadable");
  }
  const matches = items.filter((item) => item.name === key);
  if (matches.length === 0) return undefined;
  const generation = String(matches[0].generation ?? "");
  if (matches.length !== 1 || !generationPattern.test(generation)) {
    return fail("state-unreadable");
  }
  return generation;
};

export const readObject = async (request, accessToken, bucket, key, generation) => {
  const query = new URLSearchParams({ alt: "media", generation });
  const { status, body } = await readProviderJson(
    request,
    accessToken,
    `${storageApi}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}?${query}`,
    { reason: "state-unreadable" }
  );
  // The listing named this generation; losing it means the state moved.
  if (status === 404) return fail("state-changing");
  if (status !== 200) return fail("state-unreadable");
  return body;
};

/** Fails while a deploy holds the stage's lease. */
export const checkLease = async ({ request, accessToken, state, now }) => {
  const key = previewStateKey(state.stage, "__lease__");
  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return;
  const lease = await readObject(request, accessToken, state.bucket, key, generation);
  if (!isObject(lease) || !isString(lease.token) || !Number.isFinite(lease.expiresAt)) {
    return fail("state-malformed");
  }
  // A migrated stage keeps its rows elsewhere; this bucket no longer rules.
  if (lease.token === migratedLease) return fail("state-unreadable");
  if (lease.expiresAt > now()) return fail("state-busy");
};

/** Require a settled top-level resource in the live stage, without adoption markers. */
export const checkResourceRow = (row, { logicalId, resourceType }) => {
  if (!isObject(row) || (row.kind !== undefined && row.kind !== "resource")) {
    return fail("state-malformed");
  }
  if (interruptedStatuses.has(row.status)) return fail("state-interrupted");
  if (!settledStatuses.has(row.status)) return fail("state-malformed");
  if ("adopting" in row || "adoptionBlocked" in row) return fail("state-adopted");
  if (
    row.resourceType !== resourceType ||
    row.logicalId !== logicalId ||
    row.fqn !== logicalId ||
    (row.namespace !== undefined && row.namespace !== null) ||
    (row.providerMode !== undefined && row.providerMode !== "live") ||
    (row.removalPolicy !== undefined && row.removalPolicy !== "destroy")
  ) {
    return fail("state-foreign");
  }
  if (!isObject(row.props) || !isObject(row.attr)) return fail("state-foreign");
};
