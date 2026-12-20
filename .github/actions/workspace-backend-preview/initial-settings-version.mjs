// Secret Manager has no addVersion precondition. Generate settings only
// after the empty check and authorization. Never retry an uncertain write.
import { types } from "node:util";
import {
  generatePreviewApplicationSettings,
} from "../../../packages/workspace-cloud-run/src/preview-application-settings.mjs";
import {
  confirmInitialSettingsVersion,
  isEmptyPreviewSettings,
  settingsSecretScope,
} from "./database-version.mjs";
import { encodeAddVersionBody, runInitialSecretVersionWrite } from "./initial-secret-version.mjs";
import {
  accessTokenPattern,
  copyDataFields,
  isPlainData,
  isString,
  refuse,
} from "./inventory-evidence.mjs";

const inputFields = ["desired", "accessToken", "request", "authorize"];
const encoder = new TextEncoder();

const generateSettingsBody = (environmentId, state) => {
  const payloadBytes = encoder.encode(generatePreviewApplicationSettings(environmentId));
  state.erase.push(payloadBytes);
  const body = encodeAddVersionBody(payloadBytes);
  state.erase.push(body);
  payloadBytes.fill(0);
  return body;
};

const prepare = (input) => {
  if (types.isProxy(input)) return undefined;
  const copy = copyDataFields(input, inputFields);
  if (!copy) return undefined;
  const { desired, accessToken, request, authorize } = copy;
  if (!isPlainData(desired) ||
      typeof request !== "function" || types.isProxy(request) ||
      typeof authorize !== "function" || types.isProxy(authorize) ||
      !isString(accessToken) || !accessTokenPattern.test(accessToken)) {
    return undefined;
  }
  // Snapshot the canonical target before the first await so caller mutations
  // cannot redirect the write while it is in flight.
  const scope = settingsSecretScope(desired);
  if (!scope) return undefined;
  return {
    scope,
    accessToken,
    request,
    authorize,
    isEmpty: isEmptyPreviewSettings,
    confirm: confirmInitialSettingsVersion,
    buildBody: (state) => generateSettingsBody(scope.canonical.environment_id, state),
  };
};

/**
 * Generates an independent per-PR versioned canonical JSON application
 * settings payload pinned to the PR's canonical `environment_id` and stores it
 * as version 1 of the PR's empty settings secret.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   authorize: () => Promise<boolean>,
 * }} input
 * @returns {Promise<{ state: "created", value: { version: "1", createTime: string, etag: string } } |
 *   { state: "refused", reason: "invalid-input" | "not-empty" | "unauthorized" | "write-unconfirmed" }>}
 */
export const writeInitialSettingsVersion = async (...args) => {
  if (args.length !== 1) return refuse("invalid-input");
  return runInitialSecretVersionWrite(() => prepare(args[0]));
};
