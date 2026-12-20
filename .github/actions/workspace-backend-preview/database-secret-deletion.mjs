// Delete only the secret whose pinned deletion marker the Alchemy stage
// currently holds. The marker generation is the exact generation written
// by this apply. The earlier, settled generation is held by the state
// store. Recheck the live container, its sole version, its empty policy
// and lease continuity on both sides of authorization. Never read a payload.
import { isDeepStrictEqual } from "node:util";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { emptyPolicyEtag } from "./iam-policy.mjs";
import { markedDatabaseSecret } from "./environment-secret.mjs";
import {
  confirmInitialDatabaseVersion,
  databaseSecretScope,
  etagPattern,
  initialVersion,
  isSecretCreateTime,
} from "./database-version.mjs";
import { accessTokenPattern, copyDataFields, isString } from "./inventory-evidence.mjs";
import { canonicalPreviewStage, generationPattern } from "./preview-state.mjs";
import { deleteExpectingEmpty, readResource } from "./provider-read.mjs";
import { authorizeRecordWrite } from "./record-storage-write.mjs";

const reason = "secret-deletion-unconfirmed";

const isEtag = (value) => isString(value) && etagPattern.test(value);

/** A frozen copy of `{ generation, createTime, etag }`, or `undefined`. */
const copySecret = (secret) => {
  const copy = copyDataFields(secret, ["generation", "createTime", "etag"]);
  if (!copy) return;
  const { generation, createTime, etag } = copy;
  if (!isString(generation) || !generationPattern.test(generation) ||
      !isSecretCreateTime(createTime) || !isEtag(etag)) return undefined;
  return Object.freeze({ generation, createTime, etag });
};

/** A frozen copy of `{ version: "1", createTime, etag }`, or `undefined`. */
const copyVersion = (version) => {
  const copy = copyDataFields(version, ["version", "createTime", "etag"]);
  if (!copy) return;
  const { version: number, createTime, etag } = copy;
  if (number !== initialVersion || !isSecretCreateTime(createTime) || !isEtag(etag)) return undefined;
  return Object.freeze({ version: number, createTime, etag });
};

// Snapshot everything before the first await, so a caller cannot change the
// target or the expectations while the deletion is in flight.
const snapshot = (input) => {
  const copy = copyDataFields(input, ["desired", "secret", "version", "policyEtag", "accessToken", "request", "authorize"]);
  if (!copy) return;
  const { desired, secret, version, policyEtag, accessToken, request, authorize } = copy;
  const canonical = canonicalPreviewStage(desired);
  const scope = canonical && databaseSecretScope(canonical);
  const expectedSecret = copySecret(secret);
  const expectedVersion = copyVersion(version);
  if (!scope || !expectedSecret || !expectedVersion ||
      typeof policyEtag !== "string" || !isIamPolicyEtag(policyEtag) ||
      typeof accessToken !== "string" || !accessTokenPattern.test(accessToken) ||
      typeof request !== "function" || typeof authorize !== "function") return undefined;
  return {
    scope,
    source: { desired: scope.canonical, accessToken, request },
    expectedSecret,
    expectedVersion,
    policyEtag,
    authorize,
  };
};

const isDrained = async (plan, readMarker) => {
  const { source, expectedSecret, expectedVersion, policyEtag, scope } = plan;
  if (!isDeepStrictEqual(await readMarker(), expectedSecret)) return false;
  if (!await confirmInitialDatabaseVersion(source, expectedVersion)) return false;
  const policy = await readResource(source.request, source.accessToken,
    `${scope.url}:getIamPolicy?options.requestedPolicyVersion=3`, { reason });
  return emptyPolicyEtag(policy, reason) === policyEtag;
};

const retire = async (input) => {
  const plan = snapshot(input);
  if (!plan) return false;
  const { source, expectedSecret, scope } = plan;
  const readMarker = await markedDatabaseSecret(source);
  if (!await isDrained(plan, readMarker) || !await authorizeRecordWrite(plan.authorize) ||
      !await isDrained(plan, readMarker)) return false;
  const query = new URLSearchParams({ etag: expectedSecret.etag });
  if (!await deleteExpectingEmpty(source.request, source.accessToken, `${scope.url}?${query}`, reason)) return false;
  return await readResource(source.request, source.accessToken, scope.url, { reason }) === undefined;
};

/**
 * Deletes the PR's drained database secret container under its recorded etag.
 * `true` only when the secret, its sole original version and its empty policy
 * held before and after authorization, one DELETE returned an empty success and the
 * container then reads as NOT_FOUND. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   secret: { generation: string, createTime: string, etag: string },
 *   version: { version: "1", createTime: string, etag: string },
 *   policyEtag: string,
 *   accessToken: string,
 *   request: typeof fetch,
 *   authorize: () => Promise<boolean>,
 * }} input
 * @returns {Promise<boolean>}
 */
export const deleteDrainedDatabaseSecret = async (input) => {
  try {
    return await retire(input);
  } catch {
    return false;
  }
};
