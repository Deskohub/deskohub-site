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
//
// `readInitialDatabaseVersion` lists the same secret's versions with one GET
// of `/versions`, with no filter and no continuation. It returns
// `{ version: "1", createTime, etag }` only when the listing is one complete
// page holding exactly version 1, and that version passes the version
// reader's checks and reports a client-specified payload checksum. Anything
// else, including a second version in any state, returns `undefined`.
import { isDeepStrictEqual } from "node:util";
import { accessTokenPattern, hasExactKeys, isEmptyRecord, isObject, isString, isUtcTimestamp, parseJson, readBounded, sameDistinctValues, secretVersionPattern } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewDeploymentSecret,
  previewEnvironmentSecretId,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const responseLimit = 64 * 1024;
// Secret Manager's secret ID alphabet and length.
const secretIdPattern = /^[A-Za-z0-9_-]{1,255}$/;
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

/**
 * One secret the PR's environment owns in the fixed sandbox project, named by
 * the project ID, rebuilt from the canonical desired environment, or
 * `undefined`. `secretIdOf` derives the ID from the canonical environment.
 * Synchronous, so a caller can take it before its first await.
 * @param {unknown} desired
 * @param {(canonical: NonNullable<ReturnType<typeof canonicalDesired>>) => string | undefined} secretIdOf
 */
const previewSecretScope = (desired, secretIdOf) => {
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.project !== project) return undefined;
  const secretId = secretIdOf(canonical);
  if (!isString(secretId) || !secretIdPattern.test(secretId)) return undefined;
  return {
    canonical,
    secretId,
    url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}`,
  };
};

/**
 * The PR's own database secret in the fixed sandbox project, rebuilt from the
 * canonical desired environment, or `undefined`. Synchronous, so a caller can
 * take it before its first await.
 * @param {unknown} desired
 */
export const databaseSecretScope = (desired) =>
  previewSecretScope(desired, (canonical) => previewEnvironmentSecretId(canonical.environment_id, "database"));

// A deployment is a selector for its own PR-scoped record. An invalid
// selector must never resolve to the database secret.
export const deploymentSecretScope = (desired, deploymentId) => {
  try {
    return previewSecretScope(desired, (canonical) =>
      previewDeploymentSecret(canonical.environment_id, deploymentId).secretId);
  } catch {
    return undefined;
  }
};

// One bounded, read-only GET of a resource under the scope's secret. `path`
// is appended to the secret name. Returns the scope with the parsed body, or
// `undefined`.
const readSecretResource = async (scope, { accessToken, request }, path) => {
  if (!scope || typeof request !== "function" ||
      !isString(accessToken) || !accessTokenPattern.test(accessToken)) return undefined;
  const signal = AbortSignal.timeout(15_000);
  const response = await request(`${scope.url}${path}`, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    return undefined;
  }
  const body = parseJson(await readBounded(response, responseLimit, "secret-unavailable", signal), "secret-invalid");
  return { ...scope, body };
};

// The same read under the PR's own database secret.
const readDatabaseSecret = (options, path) => readSecretResource(databaseSecretScope(options.desired), options, path);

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
  return sameDistinctValues(members, expected);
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

export const initialVersion = "1";

/**
 * `{ version: "1", createTime, etag }` when `body` is version 1 of the
 * scope's secret, enabled, in the scope's region alone and written with a
 * client-specified payload checksum; otherwise `undefined`.
 * @param {unknown} body
 * @param {{ canonical: { resources: { region: string } }, secretId: string }} scope
 */
export const verifiedInitialVersion = (body, { canonical, secretId }) => {
  if (!isObject(body) || body.clientSpecifiedPayloadChecksum !== true) return undefined;
  const value = verified(body, { secretId, version: initialVersion, region: canonical.resources.region });
  return value && { version: initialVersion, createTime: value.createTime, etag: value.etag };
};

// Room for a second version in the same page: a lone version 1 must be the
// whole history, not the first entry of a longer one.
const initialListingQuery = new URLSearchParams({ pageSize: "2" });

const soleListedVersion = (body) => {
  if (!isObject(body) || !Object.hasOwn(body, "versions") ||
      !Object.keys(body).every((key) => key === "versions" || key === "totalSize")) return undefined;
  if (body.totalSize !== undefined && body.totalSize !== 1) return undefined;
  const { versions } = body;
  return Array.isArray(versions) && versions.length === 1 ? versions[0] : undefined;
};

const readInitialVersion = async (read) => read && verifiedInitialVersion(soleListedVersion(read.body), read);

/**
 * Version 1 when it is the only version in a complete listing, or `undefined`.
 * Listing is eventually consistent. An exclusive writer is still required.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ version: "1", createTime: string, etag: string } | undefined>}
 */
export const readInitialDatabaseVersion = async (options) => {
  try {
    return await readInitialVersion(await readDatabaseSecret(options, `/versions?${initialListingQuery}`));
  } catch {
    return undefined;
  }
};

/**
 * The scope's sole version 1, by a complete listing that holds it alone and
 * an independent point read of the numbered resource that agrees with it,
 * including the checksum acknowledgement; otherwise `undefined`. A listing
 * that differs from `expected`, when given, ends the read before the point
 * read. Never fetches the payload. Never throws.
 * @param {ReturnType<typeof previewSecretScope>} scope
 * @param {{ accessToken: string, request: typeof fetch }} transport
 * @param {{ version: "1", createTime: string, etag: string }} [expected]
 * @returns {Promise<{ version: "1", createTime: string, etag: string } | undefined>}
 */
const readSoleInitialSecretVersion = async (scope, transport, expected) => {
  try {
    const listed = await readInitialVersion(await readSecretResource(scope, transport, `/versions?${initialListingQuery}`));
    if (!listed || (expected && !isDeepStrictEqual(listed, expected))) return undefined;
    const read = await readSecretResource(scope, transport, `/versions/${initialVersion}`);
    return read && isDeepStrictEqual(verifiedInitialVersion(read.body, read), listed) ? listed : undefined;
  } catch {
    return undefined;
  }
};

const confirmInitialSecretVersion = async (scope, transport, expected) =>
  isDeepStrictEqual(await readSoleInitialSecretVersion(scope, transport, expected), expected);

// The listing checks the history. Also read the numbered resource itself,
// including the checksum acknowledgement. Never fetch the payload.
export const confirmInitialDatabaseVersion = async (options, expected) => {
  try {
    const { desired, request, accessToken } = options;
    return await confirmInitialSecretVersion(databaseSecretScope(desired), { request, accessToken }, expected);
  } catch {
    return false;
  }
};

export const confirmInitialDeploymentVersion = async (options, expected) => {
  try {
    const { desired, deploymentId, request, accessToken } = options;
    return await confirmInitialSecretVersion(deploymentSecretScope(desired, deploymentId), { request, accessToken }, expected);
  } catch {
    return false;
  }
};

/**
 * Version 1 of the PR's runtime secret for `deploymentId`, when a complete
 * listing holds it alone and a point read agrees, or `undefined`. Metadata
 * only: no payload, IAM or write. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   deploymentId: string,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ version: "1", createTime: string, etag: string } | undefined>}
 */
export const readInitialDeploymentVersion = async (options) => {
  try {
    const { desired, deploymentId, request, accessToken } = options;
    return await readSoleInitialSecretVersion(deploymentSecretScope(desired, deploymentId), { request, accessToken });
  } catch {
    return undefined;
  }
};
