// Only the read-only request and closure planners accept these snapshots.
// Neither accepts a writer, an authorization callback or a caller-selected target.
import { types } from "node:util";
import { decimalPattern } from "../../../../.github/actions/workspace-backend-preview/build-record.mjs";
import { copyDataFields, hasStringFields, isObject, isPlainData, isString } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewProviderCredentialKeys } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import { projectIdPattern } from "../../../../.github/actions/workspace-backend-preview/target.mjs";

export const reviewEnvKeys = Object.freeze([
  "GITHUB_EVENT_NAME",
  "GITHUB_REPOSITORY",
  "GITHUB_REPOSITORY_ID",
  "GITHUB_REPOSITORY_OWNER_ID",
  "GITHUB_REF",
  "GITHUB_REF_PROTECTED",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_WORKFLOW_SHA",
  "GITHUB_SHA",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_ATTEMPT",
  "WORKSPACE_PREVIEW_MODE",
  "PR_NUMBER",
  "HEAD_SHA",
]);

const closureFields = [
  "env", "credentials", "workflowId", "neonProjectId", "request", "connectCoordinator",
  "approvalAccessToken", "sandboxAccessToken", "receiptAccessToken",
];
export const closureCredentials = Object.freeze(["GH_TOKEN", "NEON_API_KEY"]);
const requestFields = [
  ...closureFields, "readPr", "deploymentRequestToken", "changeAccessToken", "progressAccessToken",
];
const installedFields = [...requestFields, "bindingJournalToken"];

function copyReaders(input, fields, keys) {
  const copy = copyDataFields(input, fields);
  if (!copy || !isObject(copy.env) || !isPlainData(copy.env) ||
      typeof copy.request !== "function" || typeof copy.connectCoordinator !== "function" ||
      !isString(copy.workflowId) || !decimalPattern.test(copy.workflowId) ||
      !isString(copy.neonProjectId) || !projectIdPattern.test(copy.neonProjectId) ||
      types.isProxy(copy.credentials)) return;
  const credentials = copyDataFields(copy.credentials, keys);
  if (!credentials || !Object.values(credentials).every(value => isString(value) && value === value.trim())) return;
  return { ...copy, env: structuredClone(copy.env), credentials };
}

// A supplied installation reader must never be treated as absent.
export function openReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  const fields = Object.hasOwn(input, "bindingJournalToken") ? installedFields : requestFields;
  const copy = copyReaders(input, fields, previewProviderCredentialKeys);
  if (copy && hasStringFields(copy.env, reviewEnvKeys) && typeof copy.readPr === "function") return copy;
}

export function closedReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  return copyReaders(input, closureFields, closureCredentials);
}
