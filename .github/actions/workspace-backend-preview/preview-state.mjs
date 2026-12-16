// Shared, generation-pinned reads of the per-PR Alchemy stage.
import { canonicalDesired } from "./inventory-scope.mjs";
import { accessTokenPattern, fail, hasExactKeys, isEmptyRecord, isObject, isString } from "./inventory-evidence.mjs";
import { readProviderJson } from "./provider-read.mjs";
import { previewEnvironmentState, previewSandboxProject } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const storageApi = "https://storage.googleapis.com/storage/v1";

// Rebuild the desired environment before any reads. Queue inventory reports
// input failures separately, so leave transport checks outside this guard.
export const canonicalPreviewStage = (desired) => {
  const canonical = canonicalDesired(desired);
  if (!canonical) return undefined;
  const { project, region, state } = canonical.resources;
  if (
    project !== previewSandboxProject ||
    region !== "europe-west1" ||
    state.bucket !== previewEnvironmentState.bucket ||
    state.stack !== previewEnvironmentState.stack ||
    state.stage !== canonical.environment_id
  ) return undefined;
  return canonical;
};

export const previewStageReader = ({ desired, accessToken, request, now = Date.now } = {}) => {
  const canonical = canonicalPreviewStage(desired);
  if (
    !canonical ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function" ||
    typeof now !== "function"
  ) return undefined;
  return { desired: canonical, accessToken, request, now };
};

/** The stage's own folder: every key the stage writes, and nothing a sibling stage writes. */
export const previewStagePrefix = (environmentId) => `${previewEnvironmentState.stack}/${environmentId}/`;

export const previewStateKey = (environmentId, logicalId) =>
  `${previewStagePrefix(environmentId)}${logicalId}.json`;

/**
 * Whether the stage holds no object at all, for a first-provision
 * diagnostic. Any object (a lease, a row or a nested key), any failed or
 * uncertain read, and any input the stage reader refuses reads as `false`.
 */
export const isEmptyPreviewStage = async (options) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const { state } = reader.desired.resources;
    const query = new URLSearchParams({
      prefix: previewStagePrefix(state.stage),
      maxResults: "1",
      fields: "items(name),nextPageToken",
    });
    const { status, body } = await readProviderJson(
      reader.request,
      reader.accessToken,
      `${storageApi}/b/${encodeURIComponent(state.bucket)}/o?${query}`,
      { reason: "state-unreadable" }
    );
    if (status !== 200 || !isObject(body)) return false;
    // Google omits an empty `items`; accept that or an explicit empty list only.
    return (
      isEmptyRecord(body) ||
      (hasExactKeys(body, ["items"]) && Array.isArray(body.items) && body.items.length === 0)
    );
  } catch {
    return false;
  }
};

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

export const noGrants = (value) => value === undefined || (Array.isArray(value) && value.length === 0);

// Read all roles under the same lease checks. Keep bucket keys local to
// this comparison and return only the identities used for revalidation.
export const readStableRoleIdentities = async (reader, roles, readRole, uniqueIdOf) => {
  const { desired, request, accessToken, now } = reader;
  const { state } = desired.resources;
  await checkLease({ request, accessToken, state, now });
  // Settle every read before judging, so no request outlives the call.
  const settled = await Promise.allSettled(roles.map((role) => readRole({ ...reader, role })));
  if (!settled.every(({ status }) => status === "fulfilled")) return undefined;
  const rows = settled.map(({ value }) => value);
  if (new Set(rows.map(({ identity }) => uniqueIdOf(identity))).size !== roles.length) return undefined;

  const after = await Promise.allSettled(
    rows.map(({ key }) => listGeneration(request, accessToken, state.bucket, key))
  );
  if (!after.every(({ status, value }, index) =>
    status === "fulfilled" && value === rows[index].identity.generation
  )) return undefined;
  await checkLease({ request, accessToken, state, now });
  return Object.fromEntries(roles.map((role, index) => [role, rows[index].identity]));
};
