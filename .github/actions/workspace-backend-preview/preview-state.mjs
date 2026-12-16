// Shared, generation-pinned reads of the per-PR Alchemy stage.
import { fail, isObject, isString, parseJson, readBounded } from "./inventory-evidence.mjs";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const storageApi = "https://storage.googleapis.com/storage/v1";
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

const leaseKey = (environmentId) =>
  `${previewEnvironmentState.stack}/${environmentId}/__lease__.json`;

const generationPattern = /^[1-9][0-9]{0,19}$/;
const interruptedStatuses = new Set(["creating", "updating", "deleting", "replacing", "replaced"]);
const settledStatuses = new Set(["created", "updated"]);
const migratedLease = "migrated:dynamodb";

const call = async (request, accessToken, url, { method = "GET", body, reason }) => {
  let response;
  try {
    response = await request(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Inventory",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail(reason);
  }
  if (
    !(response instanceof Response) ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response?.body?.cancel?.().catch(() => {});
    return fail(reason);
  }
  try {
    const bytes = await readBounded(response, maxBodyBytes, reason);
    return { status: response.status, body: parseJson(bytes, reason) };
  } catch {
    return fail(reason);
  }
};

/** A 200 JSON object, or `undefined` for Google's own NOT_FOUND only. */
export const readResource = async (request, accessToken, url, options) => {
  const { status, body } = await call(request, accessToken, url, options);
  if (status === 404) {
    return body?.error?.code === 404 && body?.error?.status === "NOT_FOUND"
      ? undefined
      : fail(options.reason);
  }
  if (status !== 200 || !isObject(body)) return fail(options.reason);
  return body;
};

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
  const { status, body } = await call(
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
  const { status, body } = await call(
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
  const key = leaseKey(state.stage);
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
