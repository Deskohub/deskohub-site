// Exact reader inputs shared by the review job and cleanup inspections.
import { types } from "node:util";
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { publicationTokens } from "./publication-readers.mjs";
import { decimalPattern } from "./build-record.mjs";
import { copyDataFields, distinctAccessTokens, hasStringFields, isObject, isPlainData, isString } from "./inventory-evidence.mjs";
import { previewProviderCredentialKeys } from "./provider-inventory.mjs";
import { projectIdPattern, repository } from "./target.mjs";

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
export const installedReaderFields = Object.freeze([...installedFields, "sendFrontend"]);
export const installedReviewFields = Object.freeze([...installedReaderFields, "database"]);
export const validationReviews = Object.freeze(["migration-target", "migration-confirmation", "coverage"]);
const callback = value => typeof value === "function" && !types.isProxy(value);

function copyReaders(input, fields, keys) {
  const copy = copyDataFields(input, fields);
  if (!copy || !isObject(copy.env) || !isPlainData(copy.env) ||
      !callback(copy.request) || !callback(copy.connectCoordinator) ||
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
  if (copy && hasStringFields(copy.env, reviewEnvKeys) && callback(copy.readPr)) return copy;
}

export function closedReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  return copyReaders(input, closureFields, closureCredentials);
}

function distinctReaders(credentials, tokens) {
  const vercel = [credentials.VERCEL_CLIENT_ID, credentials.VERCEL_CLIENT_SECRET, credentials.VERCEL_INSTALLATION_ID];
  return distinctAccessTokens(tokens) && !tokens.some(token => vercel.includes(token));
}

export function hasDistinctPublicationReaders(snapshot, additional = []) {
  const { credentials, receiptAccessToken } = snapshot;
  return distinctReaders(credentials, [
    ...publicationTokens(snapshot), receiptAccessToken,
    credentials.GH_TOKEN, credentials.NEON_API_KEY, ...additional,
  ]);
}

export function hasDistinctRequestReaders(snapshot, additional = []) {
  return hasDistinctPublicationReaders(snapshot, [snapshot.deploymentRequestToken, ...additional]);
}

export function hasDistinctClosureReaders(snapshot, additional = []) {
  const { approvalAccessToken, sandboxAccessToken, receiptAccessToken, credentials } = snapshot;
  return distinctReaders(credentials, [
    approvalAccessToken, sandboxAccessToken, receiptAccessToken,
    credentials.GH_TOKEN, credentials.NEON_API_KEY, ...additional,
  ]);
}

export function trustedReviewRun(env) {
  if (!hasStringFields(env, reviewEnvKeys)) return false;
  try {
    requireTrustedContext(env);
  } catch {
    return false;
  }
  return (
    env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_RUN_ATTEMPT === "1" &&
    decimalPattern.test(env.GITHUB_RUN_ID)
  );
}

// Updated approvals require both journals. Presence selects the required
// reader fields even when one has an invalid value.
function closedJournalReviewInput(input, required, checks = [], credentials = closureCredentials) {
  if (types.isProxy(input) || !isObject(input)) return;
  const journals = [...required];
  if (Object.hasOwn(input, "changeAccessToken") || Object.hasOwn(input, "progressAccessToken")) {
    journals.push("changeAccessToken", "progressAccessToken");
  }
  if (Object.hasOwn(input, "bindingJournalToken")) journals.push("bindingJournalToken");
  const callbacks = ["verifyPublishersStopped", ...checks];
  const fields = [...closureFields, ...journals, ...callbacks];
  if (checks.length) fields.push("phase");
  const snapshot = copyReaders(input, fields, credentials);
  if (!snapshot || !callbacks.every(key => callback(snapshot[key])) ||
      !trustedReviewRun(snapshot.env) ||
      !hasDistinctClosureReaders(snapshot, journals.map(key => snapshot[key]))) return;
  return snapshot;
}

const queueJournals = ["journalAccessToken"];
const deliveryJournals = [...queueJournals, "retirementAccessToken"];
const deploymentJournals = [...deliveryJournals, "deploymentJournalAccessToken"];
const deploymentChecks = ["verifyRegistryUnused", "verifyFrontendUnused"];

export const queueReviewInput = input => closedJournalReviewInput(input, queueJournals);
export const deliveryReviewInput = input => closedJournalReviewInput(input, deliveryJournals);

// Only a review of deployments or final release can read frontend metadata.
// Pick the required fields without running a getter, then copy the entire
// input (including phase) as one exact set of own data properties.
export function cleanupReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  switch (Object.getOwnPropertyDescriptor(input, "phase")?.value) {
    case "registry":
      return closedJournalReviewInput(input, deliveryJournals, ["verifyRegistryUnused"]);
    case "deployments":
      return closedJournalReviewInput(input, deploymentJournals, deploymentChecks, previewProviderCredentialKeys);
    case "release":
      return closedJournalReviewInput(input, [...deploymentJournals, "approvalReleaseAccessToken"],
        [...deploymentChecks, "readBranchSettings", "verifyExternalCleanup"], previewProviderCredentialKeys);
  }
}
