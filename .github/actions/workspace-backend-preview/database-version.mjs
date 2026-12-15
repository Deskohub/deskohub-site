// Read-only metadata of one PR's pinned database secret version.
//
// `readPreviewDatabaseVersion` reads one Secret Manager version of the PR's
// own `<environment ID>-database` secret in the fixed sandbox project with a
// single GET of the version resource. It never calls `:access`, never asks
// for or accepts a payload, never follows a redirect and never uses the
// global fetch: the caller injects `request`.
//
// It returns `{ createTime, etag }` only when the version is exactly the
// requested one, enabled, not scheduled for or already destroyed, and
// replicated by user-managed replication to the desired region alone.
// Any doubt, including a key it does not know, returns `undefined`. It never
// throws and never returns an identifier, provider message or token.
import { accessTokenPattern, hasExactKeys, isObject, isString, parseJson, readBounded, secretVersionPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewEnvironmentSecretId,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const responseLimit = 64 * 1024;
const etagPattern = /^[!-~]{1,256}$/;
// RFC 3339 in UTC as Google formats a Timestamp: `Z`, up to nanoseconds.
const createTimePattern = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})?Z$/;
// Output fields of a SecretVersion this reader understands. `payload`,
// `destroyTime`, `scheduledDestroyTime` and anything new are doubt.
const required = ["name", "createTime", "state", "replicationStatus", "etag"];
const optional = ["clientSpecifiedPayloadChecksum"];

const isCreateTime = (value) => {
  const match = isString(value) ? createTimePattern.exec(value) : null;
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return year >= 1970 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
};

const isOnlyReplica = (status, region) => {
  if (!isObject(status) || !hasExactKeys(status, ["userManaged"])) return false;
  const managed = status.userManaged;
  if (!isObject(managed) || !hasExactKeys(managed, ["replicas"])) return false;
  const { replicas } = managed;
  return Array.isArray(replicas) && replicas.length === 1 && isObject(replicas[0]) &&
    hasExactKeys(replicas[0], ["location"]) && replicas[0].location === region;
};

const verified = (body, { secretId, version, region }) => {
  if (!isObject(body)) return undefined;
  const keys = Object.keys(body);
  if (!required.every((key) => Object.hasOwn(body, key)) ||
      !keys.every((key) => required.includes(key) || optional.includes(key))) return undefined;
  if (body.clientSpecifiedPayloadChecksum !== undefined && typeof body.clientSpecifiedPayloadChecksum !== "boolean") {
    return undefined;
  }
  const names = [project, projectNumber].map((parent) => `projects/${parent}/secrets/${secretId}/versions/${version}`);
  if (!names.includes(body.name) || body.state !== "ENABLED" || !isCreateTime(body.createTime) ||
      !isString(body.etag) || !etagPattern.test(body.etag) || !isOnlyReplica(body.replicationStatus, region)) {
    return undefined;
  }
  return { createTime: body.createTime, etag: body.etag };
};

/**
 * Creation time and etag of the PR's database secret version, or `undefined`.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   version: string,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ createTime: string, etag: string } | undefined>}
 */
export const readPreviewDatabaseVersion = async (options) => {
  try {
    const { desired, version, accessToken, request } = options;
    const canonical = canonicalDesired(desired);
    if (!canonical || canonical.resources.project !== project || typeof request !== "function" ||
        typeof version !== "string" || !secretVersionPattern.test(version) ||
        !isString(accessToken) || !accessTokenPattern.test(accessToken)) return undefined;
    const secretId = previewEnvironmentSecretId(canonical.environment_id, "database");
    const url = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}/versions/${version}`;
    const response = await request(url, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!(response instanceof Response) || response.redirected || response.status !== 200) {
      await response?.body?.cancel?.().catch(() => {});
      return undefined;
    }
    const body = parseJson(await readBounded(response, responseLimit, "version-unavailable"), "version-invalid");
    return verified(body, { secretId, version, region: canonical.resources.region });
  } catch {
    return undefined;
  }
};
