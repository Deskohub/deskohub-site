// Strict projections for immutable record history. A partial page or an
// unexpected field can never establish that an operation is safe to start.
import {
  previewEnvironmentId,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern, maxMetadataBytes, storageRequest } from "./build-record.mjs";
import { deploymentRequests, deploymentConfirmations } from "./deployment-record-scope.mjs";
import { accessTokenPattern, fail, hasExactKeys, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { previewStatuses, previewStatusReceipts } from "./preview-status-history-scope.mjs";
import { repositoryId, shaPattern } from "./target.mjs";

const storageApi = "https://storage.googleapis.com/storage/v1";
const bucket = previewEnvironmentState.bucket;
const itemKeys = ["bucket", "name", "generation"];

const listVersions = async (request, accessToken, prefix, flag, limit, maxBytes) => {
  const url = `${storageApi}/b/${encodeURIComponent(bucket)}/o?${new URLSearchParams({
    prefix,
    [flag]: "true",
    maxResults: String(limit),
    projection: "noAcl",
    fields: "items(bucket,name,generation),nextPageToken",
  })}`;
  const response = await storageRequest(request, accessToken, url, { reason: "unverified" });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("unverified");
  }
  const body = parseJson(await readBounded(response, maxBytes, "unverified"), "unverified");
  if (!isObject(body) || Object.keys(body).some((field) => field !== "items")) fail("unverified");
  const items = body.items === undefined ? [] : body.items;
  if (!Array.isArray(items) || items.length >= limit) fail("unverified");
  return items.map((item) => {
    if (!isObject(item) || !hasExactKeys(item, itemKeys)) fail("unverified");
    if (item.bucket !== bucket || typeof item.name !== "string" || !item.name.startsWith(prefix)) fail("history-present");
    if (typeof item.generation !== "string" || !decimalPattern.test(item.generation)) fail("unverified");
    return item;
  });
};

async function listHistory(request, accessToken, key, flag) {
  const versions = await listVersions(request, accessToken, key, flag, 10, maxMetadataBytes);
  return versions.map(item => {
    // A longer name under the same prefix is not an empty history.
    if (item.name !== key) fail("history-present");
    return item.generation;
  });
}

/** Both histories of `key`: every stored generation, then every soft-deleted one. */
export const readHistories = async (request, accessToken, key) => ({
  stored: await listHistory(request, accessToken, key, "versions"),
  softDeleted: await listHistory(request, accessToken, key, "softDeleted"),
});

export const isUnused = ({ stored, softDeleted }) => stored.length === 0 && softDeleted.length === 0;

export const hasOnlyGeneration = ({ stored, softDeleted }, generation) =>
  stored.length === 1 && stored[0] === generation && softDeleted.length === 0;

// One outstanding request on a different commit could still create a
// deployment and a database for this branch. Account for the whole PR.
async function deploymentVersions(request, accessToken, environmentId, records) {
  const prefix = records.prefix(environmentId);
  const versions = flag => listVersions(request, accessToken, prefix, flag, 1000, 256 * 1024);
  const stored = await versions("versions");
  if ((await versions("softDeleted")).length) return;
  const heads = new Map();
  for (const { name, generation } of stored) {
    const key = records.parse(name);
    if (!key || key.environmentId !== environmentId || heads.has(key.headSha)) return;
    heads.set(key.headSha, generation);
  }
  return heads;
}

export const deploymentRequestVersions = (request, accessToken, environmentId) =>
  deploymentVersions(request, accessToken, environmentId, deploymentRequests);

export const deploymentConfirmationVersions = (request, accessToken, environmentId) =>
  deploymentVersions(request, accessToken, environmentId, deploymentConfirmations);

const maxStatusLedgerItems = 100;
const maxStatusLedgerBytes = 128 * 1024;

// Derive the PR from the full key and verify the repository as well.
export const recordPrNumber = (environmentId) => {
  const prNumber = typeof environmentId === "string" && /-([1-9][0-9]{0,8})$/.exec(environmentId)?.[1];
  if (prNumber && previewEnvironmentId({ repositoryId, prNumber }) === environmentId) return prNumber;
};

async function statusVersions(request, accessToken, environmentId, headSha, records) {
  if (
    typeof request !== "function" ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    !recordPrNumber(environmentId) ||
    typeof headSha !== "string" ||
    !shaPattern.test(headSha)
  ) {
    return;
  }
  const prefix = records.prefix(environmentId, headSha);
  const versions = (flag) => listVersions(request, accessToken, prefix, flag, maxStatusLedgerItems, maxStatusLedgerBytes);
  const stored = await versions("versions");
  if ((await versions("softDeleted")).length) return;
  const digests = new Map();
  for (const { name, generation } of stored) {
    const key = records.parse(name);
    if (!key || key.environmentId !== environmentId || key.headSha !== headSha || digests.has(key.beforeDigest)) return;
    digests.set(key.beforeDigest, generation);
  }
  return digests;
}

export const previewStatusVersions = (request, accessToken, environmentId, headSha) =>
  statusVersions(request, accessToken, environmentId, headSha, previewStatuses);

export const previewStatusReceiptVersions = (request, accessToken, environmentId, headSha) =>
  statusVersions(request, accessToken, environmentId, headSha, previewStatusReceipts);
