// Both the Node action and the unmounted API and worker use this format.
// The action runs without installed packages or application configuration.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { ownDataFields } from "./data-fields.mjs";
import {
  deskohubRepositoryId,
  environmentIdPattern,
  previewEnvironmentId,
} from "./preview-environment.mjs";

export const previewApplicationSettingsVariable =
  "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";

/**
 * @typedef {{
 *   readonly ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "PREVIEW_V1",
 *   readonly ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: string,
 *   readonly BETTER_AUTH_SECRETS: string,
 *   readonly CHECKOUT_PAY_STATE_KEYS: string,
 *   readonly RESERVATION_ACCESS_TOKEN_SECRET: string,
 * }} PreviewApplicationSettings
 */

const previewApplicationSettingsSchema =
  "workspace-preview-application-settings/v1";
const maxPreviewApplicationSettingsBytes = 1024;
const secretEntropyBytes = 32;
const minDistinctSecretChars = 8;
const base64Url32BytePattern = /^[A-Za-z0-9_-]{43}$/;
const betterAuthSecretPrefix = "1:";
const checkoutPayStateKeyPrefix = "v1:";
const accountingActiveKeyId = "PREVIEW_V1";

const topLevelKeys = ["schema", "environment_id", "settings"];
const settingKeys = [
  "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
  "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1",
  "BETTER_AUTH_SECRETS",
  "CHECKOUT_PAY_STATE_KEYS",
  "RESERVATION_ACCESS_TOKEN_SECRET",
];

// The individual keys may only come from the per-PR settings record.
/** @param {string} name */
export const isPreviewApplicationSetting = (name) =>
  settingKeys.includes(name) || name.startsWith("ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_");

/** @param {unknown} environmentId */
const canonicalEnvironmentId = (environmentId) => {
  if (
    typeof environmentId !== "string" ||
    !environmentIdPattern.test(environmentId)
  ) {
    return undefined;
  }
  const prNumber = environmentId.slice(environmentId.lastIndexOf("-") + 1);
  const canonical = previewEnvironmentId({ repositoryId: deskohubRepositoryId, prNumber });
  return canonical === environmentId ? canonical : undefined;
};

/**
 * Validates one 32-byte canonical unpadded base64url secret and erases the
 * temporary decode buffer on exit.
 * @param {unknown} value
 * @returns {value is string}
 */
const isCanonicalRandomSecret = (value) => {
  if (typeof value !== "string" || !base64Url32BytePattern.test(value)) {
    return false;
  }
  if (new Set(value).size < minDistinctSecretChars) {
    return false;
  }
  const decoded = Buffer.from(value, "base64url");
  try {
    return (
      decoded.byteLength === secretEntropyBytes &&
      decoded.toString("base64url") === value
    );
  } finally {
    decoded.fill(0);
  }
};

/**
 * @param {Record<string, unknown> | undefined} fields
 * @param {readonly string[]} expected
 * @returns {boolean}
 */
const hasExactKeys = (fields, expected) => {
  if (!fields) return false;
  const keys = Object.keys(fields);
  return (
    keys.length === expected.length &&
    expected.every((key) => Object.hasOwn(fields, key))
  );
};

// Construct the setting fields in the same order at both call sites.
/**
 * @param {string} environmentId
 * @param {PreviewApplicationSettings} settings
 */
const canonicalText = (environmentId, settings) =>
  JSON.stringify({ schema: previewApplicationSettingsSchema, environment_id: environmentId, settings });

const drawSecret = () => {
  const bytes = randomBytes(secretEntropyBytes);
  try {
    return bytes.toString("base64url");
  } finally {
    bytes.fill(0);
  }
};

/** @param {string} environmentId */
export function generatePreviewApplicationSettings(environmentId) {
  if (arguments.length !== 1 || !canonicalEnvironmentId(environmentId)) {
    throw new Error("Invalid preview application settings environment.");
  }
  try {
    const text = canonicalText(environmentId, {
      ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: accountingActiveKeyId,
      ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: drawSecret(),
      BETTER_AUTH_SECRETS: betterAuthSecretPrefix + drawSecret(),
      CHECKOUT_PAY_STATE_KEYS: checkoutPayStateKeyPrefix + drawSecret(),
      RESERVATION_ACCESS_TOKEN_SECRET: drawSecret(),
    });
    if (decodePreviewApplicationSettings(text, environmentId)) return text;
  } catch {
    // Entropy and encoding failures must not disclose settings.
  }
  throw new Error("Could not generate preview application settings.");
}

/**
 * Only accept the exact encoding for this PR. Re-encoding rejects duplicate
 * keys and alternate representations that JSON.parse would normalize.
 * @param {string} text
 * @param {string} environmentId
 * @returns {Readonly<PreviewApplicationSettings> | undefined}
 */
export function decodePreviewApplicationSettings(text, environmentId) {
  if (arguments.length !== 2) return undefined;
  if (typeof text !== "string" || typeof environmentId !== "string") {
    return undefined;
  }
  try {
    const canonicalEnv = canonicalEnvironmentId(environmentId);
    if (!canonicalEnv) return undefined;
    if (
      text.length === 0 ||
      text.length > maxPreviewApplicationSettingsBytes ||
      Buffer.byteLength(text, "utf8") > maxPreviewApplicationSettingsBytes
    ) {
      return undefined;
    }

    const top = ownDataFields(JSON.parse(text));
    if (!top || !hasExactKeys(top, topLevelKeys)) return undefined;
    if (
      top.schema !== previewApplicationSettingsSchema ||
      top.environment_id !== canonicalEnv ||
      !top.settings ||
      typeof top.settings !== "object"
    ) {
      return undefined;
    }

    const rawSettings = ownDataFields(top.settings);
    if (!rawSettings || !hasExactKeys(rawSettings, settingKeys)) {
      return undefined;
    }

    const activeKeyId = rawSettings.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID;
    const accountingRaw =
      rawSettings.ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1;
    const betterAuthSecrets = rawSettings.BETTER_AUTH_SECRETS;
    const checkoutPayStateKeys = rawSettings.CHECKOUT_PAY_STATE_KEYS;
    const reservationRaw = rawSettings.RESERVATION_ACCESS_TOKEN_SECRET;

    if (
      activeKeyId !== accountingActiveKeyId ||
      typeof betterAuthSecrets !== "string" ||
      !betterAuthSecrets.startsWith(betterAuthSecretPrefix) ||
      typeof checkoutPayStateKeys !== "string" ||
      !checkoutPayStateKeys.startsWith(checkoutPayStateKeyPrefix)
    ) {
      return undefined;
    }

    const authRaw = betterAuthSecrets.slice(betterAuthSecretPrefix.length);
    const payStateRaw = checkoutPayStateKeys.slice(
      checkoutPayStateKeyPrefix.length
    );

    if (
      !isCanonicalRandomSecret(authRaw) ||
      !isCanonicalRandomSecret(payStateRaw) ||
      !isCanonicalRandomSecret(accountingRaw) ||
      !isCanonicalRandomSecret(reservationRaw)
    ) {
      return undefined;
    }

    if (new Set([authRaw, payStateRaw, accountingRaw, reservationRaw]).size !== 4) {
      return undefined;
    }

    /** @type {PreviewApplicationSettings} */
    const settings = Object.freeze({
      ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: activeKeyId,
      ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1: accountingRaw,
      BETTER_AUTH_SECRETS: betterAuthSecrets,
      CHECKOUT_PAY_STATE_KEYS: checkoutPayStateKeys,
      RESERVATION_ACCESS_TOKEN_SECRET: reservationRaw,
    });

    return canonicalText(canonicalEnv, settings) === text
      ? settings
      : undefined;
  } catch {
    return undefined;
  }
}
