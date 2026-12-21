// Delete a PR's database or settings secret under the environment stage or
// a named deployment's runtime secret under the record stage. The
// operation derives both the provider resource and the marker reader.
// Never accept a caller-selected URL, marker or version reader.
import { isDeepStrictEqual, types } from "node:util";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { markedDatabaseSecret, markedDeploymentSecret, markedSettingsSecret } from "./environment-secret.mjs";
import { emptyPolicyEtag } from "./iam-policy.mjs";
import { confirmInitialDatabaseVersion, confirmInitialDeploymentVersion, confirmInitialSettingsVersion, databaseSecretScope, deploymentSecretScope, settingsSecretScope, etagPattern, initialVersion, isSecretCreateTime } from "./secret-version.mjs";
import { accessTokenPattern, copyDataFields, isString } from "./inventory-evidence.mjs";
import { canonicalPreviewStage, generationPattern } from "./preview-state.mjs";
import { deleteExpectingEmpty, readResource } from "./provider-read.mjs";
import { authorizeRecordWrite } from "./record-storage-write.mjs";

const reason = "secret-deletion-unconfirmed";
const sharedFields = ["desired", "secret", "version", "policyEtag", "accessToken", "request", "authorize"];

const isEtag = (value) => isString(value) && etagPattern.test(value);

// Only plain data: no proxy can answer differently to later reads.
const copyFields = (value, names) => (types.isProxy(value) ? undefined : copyDataFields(value, names));

/** A frozen copy of `{ generation, createTime, etag }`, or `undefined`. */
const copySecret = (secret) => {
  const copy = copyFields(secret, ["generation", "createTime", "etag"]);
  if (!copy) return;
  const { generation, createTime, etag } = copy;
  if (!isString(generation) || !generationPattern.test(generation) ||
      !isSecretCreateTime(createTime) || !isEtag(etag)) return undefined;
  return Object.freeze({ generation, createTime, etag });
};

/** A frozen copy of `{ version: "1", createTime, etag }`, or `undefined`. */
const copyVersion = (version) => {
  const copy = copyFields(version, ["version", "createTime", "etag"]);
  if (!copy) return;
  const { version: number, createTime, etag } = copy;
  if (number !== initialVersion || !isSecretCreateTime(createTime) || !isEtag(etag)) return undefined;
  return Object.freeze({ version: number, createTime, etag });
};

// Snapshot everything before the first await, so a caller cannot change the
// target or the expectations while the deletion is in flight.
const databaseTarget = Object.freeze({
  fields: [],
  target: (canonical) => ({
    scope: databaseSecretScope(canonical),
    marker: markedDatabaseSecret,
    confirm: confirmInitialDatabaseVersion,
  }),
});
const settingsTarget = Object.freeze({
  fields: [],
  target: (canonical) => ({
    scope: settingsSecretScope(canonical),
    marker: markedSettingsSecret,
    confirm: confirmInitialSettingsVersion,
  }),
});
const deploymentTarget = Object.freeze({
  fields: ["deploymentId", "owned"],
  target: (canonical, { deploymentId }) => ({
    scope: deploymentSecretScope(canonical, deploymentId),
    marker: (source) => markedDeploymentSecret(source, deploymentId),
    confirm: (source, version) => confirmInitialDeploymentVersion({ ...source, deploymentId }, version),
  }),
});

const snapshot = (input, { fields, target }) => {
  const copy = copyFields(input, [...sharedFields, ...fields]);
  if (!copy || (fields.includes("owned") && typeof copy.owned !== "function")) return;
  const { desired, secret, version, policyEtag, accessToken, request, authorize } = copy;
  const canonical = canonicalPreviewStage(desired);
  const chosen = canonical && target(canonical, copy);
  const expectedSecret = copySecret(secret);
  const expectedVersion = copyVersion(version);
  if (!chosen?.scope || typeof chosen.marker !== "function" || !expectedSecret || !expectedVersion ||
      typeof policyEtag !== "string" || !isIamPolicyEtag(policyEtag) ||
      typeof accessToken !== "string" || !accessTokenPattern.test(accessToken) ||
      typeof request !== "function" || typeof authorize !== "function") return undefined;
  return {
    scope: chosen.scope,
    marker: chosen.marker,
    confirm: chosen.confirm,
    source: { desired: chosen.scope.canonical, accessToken, request },
    expectedSecret,
    expectedVersion,
    policyEtag,
    authorize,
    owned: fields.includes("owned") ? copy.owned : undefined,
  };
};

const isDrained = async (plan, readMarker) => {
  const { source, expectedSecret, expectedVersion, policyEtag, scope } = plan;
  if (!isDeepStrictEqual(await readMarker(), expectedSecret)) return false;
  if (!await plan.confirm(source, expectedVersion)) return false;
  const policy = await readResource(source.request, source.accessToken,
    `${scope.url}:getIamPolicy?options.requestedPolicyVersion=3`, { reason });
  return emptyPolicyEtag(policy, reason) === policyEtag;
};

const retire = async (input, target) => {
  const plan = snapshot(input, target);
  if (!plan) return false;
  const { source, expectedSecret, scope } = plan;
  const readMarker = await plan.marker(source);
  if (!await isDrained(plan, readMarker) || !await authorizeRecordWrite(plan.authorize) ||
      !await isDrained(plan, readMarker)) return false;
  // The final version and policy reads can outlive the executing store's
  // lease. Pin the marker again and ask that store about its own generation.
  if (plan.owned && (!isDeepStrictEqual(await readMarker(), expectedSecret) ||
      !await authorizeRecordWrite(plan.owned))) return false;
  const query = new URLSearchParams({ etag: expectedSecret.etag });
  if (!await deleteExpectingEmpty(source.request, source.accessToken, `${scope.url}?${query}`, reason)) return false;
  return await readResource(source.request, source.accessToken, scope.url, { reason }) === undefined;
};

const deleteDrainedSecret = async (input, target) => {
  try {
    return await retire(input, target);
  } catch {
    return false;
  }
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
export const deleteDrainedDatabaseSecret = (input) => deleteDrainedSecret(input, databaseTarget);

/** @type {typeof deleteDrainedDatabaseSecret} */
export const deleteDrainedSettingsSecret = (input) => deleteDrainedSecret(input, settingsTarget);

/**
 * Deletes one retired deployment's drained runtime secret container under
 * its recorded etag. `true` only when the record stack's deleting row for
 * that secret, with no reader left, the secret, its sole original version
 * and its empty policy held before and after authorization, one DELETE
 * returned an empty success and the container then reads as NOT_FOUND.
 * Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   deploymentId: string,
 *   owned: () => Promise<boolean>,
 *   secret: { generation: string, createTime: string, etag: string },
 *   version: { version: "1", createTime: string, etag: string },
 *   policyEtag: string,
 *   accessToken: string,
 *   request: typeof fetch,
 *   authorize: () => Promise<boolean>,
 * }} input
 * @returns {Promise<boolean>}
 */
export const deleteDrainedDeploymentSecret = (input) => deleteDrainedSecret(input, deploymentTarget);
