// Read-only metadata of one PR's database secret.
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
//
// `readPreviewDatabaseAccess` reads the same secret's IAM policy with one GET
// of `:getIamPolicy` and returns its etag only when the policy grants
// `roles/secretmanager.secretAccessor`, unconditionally, to exactly the PR's
// own API and worker service accounts and grants nothing else. It shares the
// guarded request, input checks and failure rules of the version reader.
//
// `isEmptyPreviewDatabase` lists the same secret's versions with one GET of
// `/versions`, asking only for one version name and the next page token, and
// no filter. It is `true` only for a complete empty listing: `{}` or an empty
// `versions` array alone. Any listed version in any state, a next page, an
// unexpected key, a missing secret or any other doubt is `false`. It reads
// metadata only and does not check the secret's ownership or access policy.
import { accessTokenPattern, hasExactKeys, isEmptyRecord, isObject, isString, isUtcTimestamp, parseJson, readBounded, secretVersionPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewEnvironmentSecretId,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const responseLimit = 64 * 1024;
export const isSecretCreateTime = (value) =>
  isUtcTimestamp(value, { fractionalSeconds: true }) && value >= "1970";
export const etagPattern = /^[!-~]{1,256}$/;
// Output fields of a SecretVersion this reader understands. `payload`,
// `destroyTime`, `scheduledDestroyTime` and anything new are doubt.
const required = ["name", "createTime", "state", "replicationStatus", "etag"];
const optional = ["clientSpecifiedPayloadChecksum"];

export const isOnlyReplica = (status, region) => {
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
  if (!names.includes(body.name) || body.state !== "ENABLED" ||
      !isSecretCreateTime(body.createTime) ||
      !isString(body.etag) || !etagPattern.test(body.etag) || !isOnlyReplica(body.replicationStatus, region)) {
    return undefined;
  }
  return { createTime: body.createTime, etag: body.etag };
};

// One bounded, read-only GET of a resource under the PR's own database secret.
// `path` is appended to the secret name. Returns the canonical desired
// environment, the secret ID and the parsed body, or `undefined`.
const readDatabaseSecret = async ({ desired, accessToken, request }, path) => {
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.project !== project || typeof request !== "function" ||
      !isString(accessToken) || !accessTokenPattern.test(accessToken)) return undefined;
  const secretId = previewEnvironmentSecretId(canonical.environment_id, "database");
  const url = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}${path}`;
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
  const body = parseJson(await readBounded(response, responseLimit, "secret-unavailable"), "secret-invalid");
  return { canonical, secretId, body };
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
    const { version } = options;
    if (typeof version !== "string" || !secretVersionPattern.test(version)) return undefined;
    const read = await readDatabaseSecret(options, `/versions/${version}`);
    if (!read) return undefined;
    return verified(read.body, { secretId: read.secretId, version, region: read.canonical.resources.region });
  } catch {
    return undefined;
  }
};

const accessorRole = "roles/secretmanager.secretAccessor";
const accessorAccounts = ["api", "worker"];

const grantsOnlyRuntimeAccess = (policy, serviceAccounts) => {
  if (!isObject(policy)) return false;
  const keys = Object.keys(policy);
  if (!keys.includes("bindings") || !keys.includes("etag") ||
      !keys.every((key) => key === "bindings" || key === "etag" || key === "version")) return false;
  if (policy.version !== undefined && policy.version !== 1 && policy.version !== 3) return false;
  if (!isString(policy.etag) || !etagPattern.test(policy.etag)) return false;
  const { bindings } = policy;
  if (!Array.isArray(bindings) || bindings.length !== 1) return false;
  const [binding] = bindings;
  if (!isObject(binding) || !hasExactKeys(binding, ["role", "members"]) || binding.role !== accessorRole) return false;
  const { members } = binding;
  const expected = accessorAccounts.map((account) => `serviceAccount:${serviceAccounts[account]}`);
  return Array.isArray(members) && members.length === expected.length &&
    new Set(members).size === members.length && members.every((member) => expected.includes(member));
};

/**
 * Etag of the PR's database secret IAM policy when it grants secret access
 * to exactly the PR's API and worker service accounts, or `undefined`.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<string | undefined>}
 */
export const readPreviewDatabaseAccess = async (options) => {
  try {
    const read = await readDatabaseSecret(options, ":getIamPolicy?options.requestedPolicyVersion=3");
    if (!read || !grantsOnlyRuntimeAccess(read.body, read.canonical.resources.service_accounts)) return undefined;
    return read.body.etag;
  } catch {
    return undefined;
  }
};

const emptyListingQuery = new URLSearchParams({ pageSize: "1", fields: "versions(name),nextPageToken" });

const isEmptyListing = (body) =>
  isEmptyRecord(body) ||
  (isObject(body) && hasExactKeys(body, ["versions"]) && Array.isArray(body.versions) && body.versions.length === 0);

/**
 * Whether the PR's database secret has no version at all, in any state.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<boolean>}
 */
export const isEmptyPreviewDatabase = async (options) => {
  try {
    const read = await readDatabaseSecret(options, `/versions?${emptyListingQuery}`);
    return read !== undefined && isEmptyListing(read.body);
  } catch {
    return false;
  }
};
