// Read-only build record of one PR's on-demand Workspace preview.
//
// Each environment keeps one record at `buildRecordKey(environmentId)` in the
// per-PR Alchemy state bucket, outside every stack's prefix. It names the
// trusted workflow that may build the environment and, while a build runs,
// the run that claimed it. `readBuildRecord` reads it with GET requests only:
//
// 1. the state bucket's metadata, to confirm the bucket belongs to the
//    sandbox project by number;
// 2. the record's metadata, for its live generation;
// 3. the record's bytes, pinned to that generation with `ifGenerationMatch`,
//    and accepted only when the response names the same generation.
//
// It resolves to `{ generation, claim }` only for a record that binds exactly
// this repository, environment, PR and workflow; `claim` is `null` for an
// explicitly initialized idle record. Every doubt, including a missing
// record, resolves to `undefined`: uncertainty never reads as idle. No
// provider message, body or credential leaves this module.
//
// The caller derives `desired` and `workflowId` from trusted inputs, never
// from PR code, the PR's environment or the request. It still has to confirm
// the generation stays unchanged around its other observations.
import {
  environmentIdPattern,
  previewEnvironmentState,
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, fail, hasExactKeys, isObject, isString, parseJson, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { repositoryId, shaPattern } from "./target.mjs";

export const buildRecordSchema = "workspace-preview-build/v1";

const storageApi = "https://storage.googleapis.com/storage/v1";
const recordPrefix = "preview-builds/v1/";
export const maxMetadataBytes = 64 * 1024;
export const maxBuildRecordBytes = 4 * 1024;
const requestTimeoutMs = 15_000;

/** A GCS generation, a GitHub run ID or a run attempt. */
export const decimalPattern = /^[1-9][0-9]{0,19}$/;

/** The record a claim's binding names, owned by it or idle. */
export const buildRecordFor = (claim, owned) => ({
  schema: buildRecordSchema,
  repository_id: claim.repository_id,
  environment_id: claim.environment_id,
  pr_number: claim.pr_number,
  workflow_id: claim.workflow_id,
  owner: owned
    ? {
        run_id: claim.run_id,
        run_attempt: claim.run_attempt,
        workflow_sha: claim.workflow_sha,
        head_sha: claim.head_sha,
      }
    : null,
});

const recordKeys = ["schema", "repository_id", "environment_id", "pr_number", "workflow_id", "owner"];
const ownerKeys = ["run_id", "run_attempt", "workflow_sha", "head_sha"];

/**
 * The object that holds one environment's build record. It lives beside, not
 * inside, the Alchemy stack's `<stack>/<stage>/` prefix, so no stack row and
 * no state lease ever share its name.
 * @param {string} environmentId
 */
export const buildRecordKey = (environmentId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  return `${recordPrefix}${environmentId}.json`;
};

/**
 * The bucket and key, only for a canonical desired environment of this
 * repository. `canonical` is the rebuilt copy every later step must use.
 */
export const buildRecordScope = (desired) => {
  const canonical = canonicalDesired(desired);
  if (!canonical) return undefined;
  const { resources } = canonical;
  if (
    resources.project !== project ||
    resources.repository_id !== String(repositoryId) ||
    resources.state?.bucket !== previewEnvironmentState.bucket ||
    resources.state.stack === recordPrefix.split("/")[0] ||
    canonical.environment_id !== resources.environment_id ||
    !environmentIdPattern.test(canonical.environment_id)
  ) {
    return undefined;
  }
  return {
    canonical,
    bucket: resources.state.bucket,
    key: buildRecordKey(canonical.environment_id),
    environmentId: canonical.environment_id,
    repositoryId: resources.repository_id,
    prNumber: resources.pr_number,
  };
};

/**
 * One Cloud Storage request that never follows a redirect. Resolves to the
 * `Response` for any status, or fails with `reason` when the transport fails,
 * answers with something other than a `Response`, or was redirected. The
 * caller reads or cancels the body.
 */
export const storageRequest = async (request, accessToken, url, { method = "GET", headers = {}, body, reason }) => {
  let response;
  try {
    response = await request(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Build-Record",
        ...headers,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail(reason);
  }
  if (!(response instanceof Response)) return fail(reason);
  if (response.redirected) {
    await response.body?.cancel().catch(() => {});
    return fail(reason);
  }
  return response;
};

const get = async (request, accessToken, url) => {
  const response = await storageRequest(request, accessToken, url, { reason: "unreadable" });
  if (response.status !== 200) {
    // Missing, moved, forbidden or failing: none proves anything.
    await response.body?.cancel().catch(() => {});
    return fail("unreadable");
  }
  return response;
};

const getJson = async (request, accessToken, url, limit) => {
  const response = await get(request, accessToken, url);
  const body = parseJson(await readBounded(response, limit, "unreadable"), "malformed");
  return isObject(body) ? body : fail("malformed");
};

const bucketUrl = (bucket) => `${storageApi}/b/${encodeURIComponent(bucket)}`;
const objectUrl = (bucket, key) => `${bucketUrl(bucket)}/o/${encodeURIComponent(key)}`;

/** The state bucket is the one named, in the sandbox project. */
export const checkRecordBucket = async (request, accessToken, bucket) => {
  const metadata = await getJson(
    request,
    accessToken,
    `${bucketUrl(bucket)}?${new URLSearchParams({ fields: "name,projectNumber" })}`,
    maxMetadataBytes
  );
  if (metadata.name !== bucket || ![projectNumber, Number(projectNumber)].includes(metadata.projectNumber)) {
    fail("bucket-foreign");
  }
};

/** The live generation of the record. */
const readGeneration = async (request, accessToken, bucket, key, withCreationTime) => {
  const fields = withCreationTime ? "bucket,name,generation,timeCreated" : "bucket,name,generation";
  const metadata = await getJson(
    request,
    accessToken,
    `${objectUrl(bucket, key)}?${new URLSearchParams({ fields })}`,
    maxMetadataBytes
  );
  if (
    metadata.bucket !== bucket ||
    metadata.name !== key ||
    typeof metadata.generation !== "string" ||
    !decimalPattern.test(metadata.generation)
  ) {
    fail("malformed");
  }
  return { generation: metadata.generation, createdAt: metadata.timeCreated };
};

/** The object's raw bytes, only while `generation` is still the live one. */
const readContent = async (request, accessToken, bucket, key, generation, limit) => {
  const response = await get(
    request,
    accessToken,
    `${objectUrl(bucket, key)}?${new URLSearchParams({ alt: "media", ifGenerationMatch: generation })}`
  );
  const encoding = response.headers.get("x-goog-stored-content-encoding");
  if (
    response.headers.get("x-goog-generation") !== generation ||
    (encoding !== null && encoding !== "identity")
  ) {
    await response.body?.cancel().catch(() => {});
    fail("generation-mismatch");
  }
  return readBounded(response, limit, "unreadable");
};

/**
 * Reads one object of the sandbox state bucket with GET requests only: the
 * bucket's project, the object's live generation, then at most `limit` raw
 * bytes pinned to that generation. A drain also requests the provider's
 * creation time on that generation. Throws on a write between the reads.
 */
export const readPinnedBytes = async ({ request, accessToken, bucket, key, limit, withCreationTime = false }) => {
  await checkRecordBucket(request, accessToken, bucket);
  const { generation, createdAt } = await readGeneration(request, accessToken, bucket, key, withCreationTime);
  const bytes = await readContent(request, accessToken, bucket, key, generation, limit);
  return { generation, bytes, createdAt };
};

/**
 * Reads one JSON object of the sandbox state bucket with GET requests only:
 * the bucket's project, the object's live generation, then at most `limit`
 * bytes pinned to that generation. Resolves to `{ generation, body }`; fails
 * with a fixed reason on any doubt, including a write between the reads.
 */
export const readPinnedObject = async (input) => {
  const { generation, bytes } = await readPinnedBytes(input);
  return { generation, body: parseJson(bytes, "malformed") };
};

/**
 * The claim a record holds, `null` when idle; fails for any other record.
 * Its flattened shape is the one `readBuildRecord` returns.
 */
export const readClaim = (record, scope, workflowId) => {
  if (!isObject(record) || !hasExactKeys(record, recordKeys)) fail("malformed");
  if (
    record.schema !== buildRecordSchema ||
    record.repository_id !== scope.repositoryId ||
    record.environment_id !== scope.environmentId ||
    record.pr_number !== scope.prNumber ||
    record.workflow_id !== workflowId
  ) {
    fail("foreign");
  }
  const { owner } = record;
  if (owner === null) return null;
  if (
    !isObject(owner) ||
    !hasExactKeys(owner, ownerKeys) ||
    !isString(owner.run_id) ||
    !decimalPattern.test(owner.run_id) ||
    !isString(owner.run_attempt) ||
    !decimalPattern.test(owner.run_attempt) ||
    !isString(owner.workflow_sha) ||
    !shaPattern.test(owner.workflow_sha) ||
    !isString(owner.head_sha) ||
    // Any head of this PR may hold the claim; an older one blocks a new build.
    !shaPattern.test(owner.head_sha)
  ) {
    fail("malformed");
  }
  return {
    repository_id: record.repository_id,
    environment_id: record.environment_id,
    pr_number: record.pr_number,
    workflow_id: record.workflow_id,
    run_id: owner.run_id,
    run_attempt: owner.run_attempt,
    workflow_sha: owner.workflow_sha,
    head_sha: owner.head_sha,
  };
};

/**
 * Reads one PR's build record. Resolves to `{ generation, claim }`, where
 * `generation` is the record's verified live GCS generation and `claim` is
 * `null` for an initialized idle record or the claiming run, or to
 * `undefined` whenever anything is unverified. Never throws.
 * @param {{ desired: unknown, accessToken: unknown, workflowId: unknown, request?: typeof fetch }} input
 * @returns {Promise<{ generation: string, claim: null | {
 *   repository_id: string, environment_id: string, pr_number: string,
 *   workflow_id: string, run_id: string, run_attempt: string,
 *   workflow_sha: string, head_sha: string } } | undefined>}
 */
export const readBuildRecord = async ({ desired, accessToken, workflowId, request = fetch }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return undefined;
  if (typeof workflowId !== "string" || !decimalPattern.test(workflowId)) return undefined;
  if (typeof request !== "function") return undefined;
  try {
    const { generation, body } = await readPinnedObject({
      request,
      accessToken,
      bucket: scope.bucket,
      key: scope.key,
      limit: maxBuildRecordBytes,
    });
    return { generation, claim: readClaim(body, scope, workflowId) };
  } catch {
    return undefined;
  }
};
