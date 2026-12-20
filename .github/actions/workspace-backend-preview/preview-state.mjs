import { generationPattern } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
// Shared, generation-pinned reads of the per-PR Alchemy stage.
import { canonicalDesired } from "./inventory-scope.mjs";
import { accessTokenPattern, fail, hasExactKeys, hasStringFields, isEmptyRecord, isObject, isString } from "./inventory-evidence.mjs";
import { readProviderJson } from "./provider-read.mjs";
import { previewEnvironmentState, previewRecordStack, previewSandboxProject } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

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

/** One stack's folder for one stage: every key it writes, and nothing a sibling stage or stack writes. */
export const previewStackPrefix = (stack, environmentId) => `${stack}/${environmentId}/`;

/** The stage's own folder: every key the stage writes, and nothing a sibling stage writes. */
export const previewStagePrefix = (environmentId) => previewStackPrefix(previewEnvironmentState.stack, environmentId);

export const previewStackKey = (stack, environmentId, logicalId) =>
  `${previewStackPrefix(stack, environmentId)}${logicalId}.json`;

export const previewStateKey = (environmentId, logicalId) =>
  previewStackKey(previewEnvironmentState.stack, environmentId, logicalId);

export const previewRecordStateKey = (environmentId, logicalId) =>
  previewStackKey(previewRecordStack, environmentId, logicalId);

// One listing of one stack's folder for the canonical stage. The bucket and
// stage come only from the canonical environment; the stack is a constant.
const observeStackFolder = async (options, stack) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return "unknown";
    const { state } = reader.desired.resources;
    const prefix = previewStackPrefix(stack, state.stage);
    const query = new URLSearchParams({
      prefix,
      maxResults: "1",
      fields: "items(name),nextPageToken",
    });
    const { status, body } = await readProviderJson(
      reader.request,
      reader.accessToken,
      `${storageApi}/b/${encodeURIComponent(state.bucket)}/o?${query}`,
      { reason: "state-unreadable" }
    );
    if (status !== 200 || !isObject(body)) return "unknown";
    // Google omits an empty `items`; accept that or an explicit empty list only.
    if (isEmptyRecord(body)) return "absent";
    if (!Array.isArray(body.items)) return "unknown";
    if (hasExactKeys(body, ["items"]) && body.items.length === 0) return "absent";
    const continued = hasExactKeys(body, ["items", "nextPageToken"]);
    if (!hasExactKeys(body, ["items"]) && !(continued && isString(body.nextPageToken))) return "unknown";
    if (body.items.length !== 1) return "unknown";
    const [item] = body.items;
    return isObject(item) && hasExactKeys(item, ["name"]) && typeof item.name === "string" &&
      item.name.startsWith(prefix)
      ? "present"
      : "unknown";
  } catch {
    return "unknown";
  }
};

/**
 * What one listing of the environment stage folder shows, for
 * first-provision and teardown diagnostics:
 * - `"absent"`: a successful listing with no object, either Google's
 *   omitted `items` or an explicit empty list, and nothing else.
 * - `"present"`: a successful listing naming exactly one object inside the
 *   stage folder (a lease, a row, a nested key or the folder key itself),
 *   optionally with a non-empty continuation token.
 * - `"unknown"`: any other answer, any failed or uncertain read, and any
 *   input the stage reader refuses. Never throws.
 */
export const observePreviewStage = (options) => observeStackFolder(options, previewEnvironmentState.stack);

/**
 * The same observation for the record stack's folder of the same canonical
 * stage (`previewRecordStack/<environment_id>/`). The record stack is never
 * accepted as the environment's own stack, so only the canonical environment
 * selects this folder.
 */
export const observePreviewRecordStage = (options) => observeStackFolder(options, previewRecordStack);

/** One listing of each stack's folder, environment first. Never throws. */
export const observePreviewStages = async (options) => {
  const environment = await observePreviewStage(options);
  const record = await observePreviewRecordStage(options);
  return { environment, record };
};

/** Whether both observations are `"absent"`. */
export const arePreviewStagesAbsent = (stages) => stages.environment === "absent" && stages.record === "absent";

/**
 * Whether the environment stage holds no object at all. Only an `"absent"`
 * observation reads as `true`. This alone never shows a preview is unused.
 */
export const isEmptyPreviewStage = async (options) => (await observePreviewStage(options)) === "absent";

/**
 * Whether neither stack holds any object for this stage, from two complete
 * rounds of listings that each read `"absent"`. A record row alone, a
 * lease, a failed or partial listing, or a key that comes or goes between
 * the rounds reads as `false`.
 */
export const isEmptyPreviewStages = async (options) => {
  if (!arePreviewStagesAbsent(await observePreviewStages(options))) return false;
  return arePreviewStagesAbsent(await observePreviewStages(options));
};

export { generationPattern };
const interruptedStatuses = new Set(["creating", "updating", "deleting", "replacing", "replaced"]);
const settledStatuses = new Set(["created", "updated"]);
const migratedLease = "migrated:dynamodb";

/**
 * Every object whose name starts with `prefix`, from one complete listing of
 * at most `limit` objects, with the generation Cloud Storage reports. A partial
 * (continued) or malformed listing fails; generations are left to the caller.
 */
export const listObjects = async (request, accessToken, bucket, prefix, limit = 10) => {
  const query = new URLSearchParams({
    prefix,
    maxResults: String(limit),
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
  if (!Array.isArray(items) || items.length > limit || !items.every((item) => isObject(item) && isString(item.name))) {
    return fail("state-unreadable");
  }
  return items;
};

// List an entire known stack for a PR. Extra objects (including outputs),
// unknown or repeated IDs, moved keys and partial listings are all doubt.
// A held lease can be renewed without changing a resource generation.
export async function previewStageGenerations({desired,request,accessToken}, stack, logicalIds, held = false) {
  const { bucket, stage } = desired.resources.state;
  const ids = held ? [...logicalIds,"__lease__"] : logicalIds;
  const expected = new Map(ids.map(id => [previewStackKey(stack,stage,id),id]));
  if (expected.size !== ids.length) return;
  const items = await listObjects(request,accessToken,bucket,previewStackPrefix(stack,stage),ids.length+1);
  if (items.length !== expected.size) return;
  const rows = new Map();
  for (const item of items) {
    if (!hasStringFields(item,["name","generation"]) || !generationPattern.test(item.generation)) return;
    const id=expected.get(item.name);
    if (!id || !expected.delete(item.name)) return;
    if (id !== "__lease__") rows.set(id,item.generation);
  }
  if (rows.size !== logicalIds.length) return;
  return Object.freeze(Object.fromEntries(logicalIds.map(id=>[id,rows.get(id)])));
}

/**
 * The generation of the one object named `key`, or `undefined` when a
 * successful listing of the bucket shows none. A missing or unreadable
 * bucket never reads as an absent object.
 */
export const listGeneration = async (request, accessToken, bucket, key) => {
  const items = await listObjects(request, accessToken, bucket, key);
  const matches = items.filter((item) => item.name === key);
  if (matches.length === 0) return undefined;
  const generation = String(matches[0].generation ?? "");
  if (matches.length !== 1 || !generationPattern.test(generation)) {
    return fail("state-unreadable");
  }
  return generation;
};

// An older version has no live listing to corroborate it. Require the
// media response itself to acknowledge the journal's exact generation.
export const readObject = async (request, accessToken, bucket, key, generation, { historical = false } = {}) => {
  const query = new URLSearchParams({ alt: "media", generation });
  const { status, body } = await readProviderJson(
    request,
    accessToken,
    `${storageApi}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}?${query}`,
    { reason: "state-unreadable", mediaGeneration: historical ? generation : undefined }
  );
  // The listing named this generation; losing it means the state moved.
  if (status === 404) return fail("state-changing");
  if (status !== 200) return fail("state-unreadable");
  return body;
};

// A migrated stage keeps its authoritative rows elsewhere.
const holding = (lease, now) => {
  if (!isObject(lease) || !isString(lease.token) || !Number.isFinite(lease.expiresAt)) {
    return fail("state-malformed");
  }
  if (lease.token === migratedLease) return fail("state-unreadable");
  return lease.expiresAt > now();
};

export const checkIdleLease = (lease, now) => {
  if (holding(lease, now)) return fail("state-busy");
};

const currentLease = async ({ request, accessToken, state, stack = previewEnvironmentState.stack }) => {
  const key = previewStackKey(stack, state.stage, "__lease__");
  const generation = await listGeneration(request, accessToken, state.bucket, key);
  if (generation === undefined) return;
  return readObject(request, accessToken, state.bucket, key, generation);
};

/** Fails while a deploy holds the stage's lease. */
export const checkLease = async (input) => {
  const lease = await currentLease(input);
  if (lease !== undefined) checkIdleLease(lease, input.now);
};

// Used inside an apply. Renewals may change the generation. The original
// holder must still own the unexpired lease. Only the Alchemy store can
// establish that this holder is our run, just before it permits a write.
export const requireSameLease = async (input) => {
  const original = await currentLease(input);
  if (!holding(original, Date.now)) return fail("state-changing");
  return async () => {
    const current = await currentLease(input);
    if (!holding(current, Date.now) || current.token !== original.token) return fail("state-changing");
  };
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

// Each read returns { key, identity }. An absent identity pins absence:
// the key must still be missing on the second listing.
export const readStableRows = async (reader, items, readRow, valid, { held = false, observe, stack } = {}) => {
  const { desired, request, accessToken, now } = reader;
  const { state } = desired.resources;
  const scope = { request, accessToken, state, now, stack };
  const recheck = held ? await requireSameLease(scope) : () => checkLease(scope);
  if (!held) await recheck();
  // Settle every read before judging, so no request outlives the call.
  const settled = await Promise.allSettled(items.map((item) => readRow(item)));
  if (!settled.every(({ status }) => status === "fulfilled")) return undefined;
  const rows = settled.map(({ value }) => value);
  const identities = rows.map(({ identity }) => identity);
  if (!valid(identities)) return undefined;

  // Check any related provider evidence between these same two listings.
  if (observe && await observe() !== true) return undefined;
  const after = await Promise.allSettled(
    rows.map(({ key }) => listGeneration(request, accessToken, state.bucket, key))
  );
  if (!after.every(({ status, value }, index) =>
    status === "fulfilled" && value === identities[index]?.generation
  )) return undefined;
  await recheck();
  return identities;
};

export const readStableRoleIdentities = async (reader, roles, readRole, uniqueIdOf, { held = false } = {}) => {
  const identities = await readStableRows(
    reader, roles,
    (role) => readRole({ ...reader, role }),
    (values) => new Set(values.map(uniqueIdOf)).size === roles.length,
    { held }
  );
  if (!identities) return undefined;
  return Object.fromEntries(roles.map((role, index) => [role, identities[index]]));
};
