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
const installedReaderFields = [...installedFields, "sendFrontend"];
export const validationReviews = Object.freeze(["migration-target", "migration-confirmation", "coverage"]);
export const isReviewCallback = value => typeof value === "function" && !types.isProxy(value);

function copyReaders(input, fields, keys) {
  const copy = copyDataFields(input, fields);
  if (!copy || !isObject(copy.env) || !isPlainData(copy.env) ||
      !isReviewCallback(copy.request) || !isReviewCallback(copy.connectCoordinator) ||
      !isString(copy.workflowId) || !decimalPattern.test(copy.workflowId) ||
      !isString(copy.neonProjectId) || !projectIdPattern.test(copy.neonProjectId) ||
      types.isProxy(copy.credentials)) return;
  const credentials = copyDataFields(copy.credentials, keys);
  if (!credentials || !Object.values(credentials).every(value => isString(value) && value === value.trim())) return;
  return { ...copy, env: structuredClone(copy.env), credentials };
}

function copyOpenReaders(input, fields) {
  const copy = copyReaders(input, fields, previewProviderCredentialKeys);
  if (copy && hasStringFields(copy.env, reviewEnvKeys) && isReviewCallback(copy.readPr)) return copy;
}

// A supplied installation reader must never be treated as absent.
export function openReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  return copyOpenReaders(input, Object.hasOwn(input, "bindingJournalToken") ? installedFields : requestFields);
}

// Each installed review requires the journal reader and the trusted probe,
// together with just the evidence fields for the selected operation.
export function installedReviewInput(input, evidenceFields) {
  if (types.isProxy(input) || !isObject(input)) return;
  const copy = copyOpenReaders(input, [...installedReaderFields, ...evidenceFields]);
  if (copy && isReviewCallback(copy.sendFrontend)) return copy;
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
function journalReaders(input, { journals: required, checks, credentials = closureCredentials, phase }) {
  if (types.isProxy(input) || !isObject(input)) return;
  const journals = [...required];
  if (Object.hasOwn(input, "changeAccessToken") || Object.hasOwn(input, "progressAccessToken")) {
    journals.push("changeAccessToken", "progressAccessToken");
  }
  if (Object.hasOwn(input, "bindingJournalToken")) journals.push("bindingJournalToken");
  const fields = [...closureFields, ...journals, ...checks];
  if (phase) fields.push("phase");
  const snapshot = copyReaders(input, fields, credentials);
  if (!snapshot || !checks.every(key => isReviewCallback(snapshot[key])) ||
      !hasDistinctClosureReaders(snapshot, journals.map(key => snapshot[key]))) return;
  return snapshot;
}

const queueJournals = ["journalAccessToken"];
const deliveryJournals = [...queueJournals, "retirementAccessToken"];
const deploymentJournals = [...deliveryJournals, "deploymentJournalAccessToken"];
const publisherChecks = Object.freeze(["verifyPublishersStopped"]);
const registryChecks = Object.freeze([...publisherChecks, "verifyRegistryUnused"]);
const deploymentChecks = Object.freeze([...registryChecks, "verifyFrontendUnused"]);
const releaseChecks = Object.freeze([...deploymentChecks, "readBranchSettings", "verifyExternalCleanup"]);

// Admission and drain still require the live deployment. Keep their provider
// readers out of the closed-PR queue and delivery reviews.
const shutdownStages = new Map([
  ["admission", { journals: [], checks: Object.freeze([]), credentials: previewProviderCredentialKeys }],
  ["drain", { journals: [], checks: publisherChecks, credentials: previewProviderCredentialKeys }],
  ["queues", { journals: queueJournals, checks: publisherChecks }],
  ["delivery", { journals: deliveryJournals, checks: publisherChecks }],
  ["registry", { phase: true, journals: deliveryJournals, checks: registryChecks }],
  ["deployments", { phase: true, journals: deploymentJournals, checks: deploymentChecks, credentials: previewProviderCredentialKeys }],
  ["release", {
    phase: true,
    journals: [...deploymentJournals, "approvalReleaseAccessToken"],
    checks: releaseChecks,
    credentials: previewProviderCredentialKeys,
  }],
]);

export const shutdownReviewChecks = choice => shutdownStages.get(choice)?.checks;

const distinctProviderReaders = ({ credentials }) =>
  new Set(Object.values(credentials)).size === previewProviderCredentialKeys.length;

// Copy only. The drain planner reports mode-off separately before checking
// the trusted run and the deployment binding.
export function copyOpenDrainReaders(input) {
  const snapshot = journalReaders(input, shutdownStages.get("drain"));
  if (snapshot && hasStringFields(snapshot.env, reviewEnvKeys) && distinctProviderReaders(snapshot)) return snapshot;
}

export function admissionReviewInput(input) {
  const snapshot = shutdownReviewInput(input, "admission");
  if (snapshot?.env.WORKSPACE_PREVIEW_MODE === "on-demand") return snapshot;
}

export function shutdownReviewInput(input, choice) {
  const stage = shutdownStages.get(choice);
  if (!stage) return;
  const snapshot = journalReaders(input, stage);
  if (!snapshot || !trustedReviewRun(snapshot.env)) return;
  if ((choice === "admission" || choice === "drain") && !distinctProviderReaders(snapshot)) return;
  if (stage.phase && snapshot.phase !== choice) return;
  return snapshot;
}

export const queueReviewInput = input => shutdownReviewInput(input, "queues");
export const deliveryReviewInput = input => shutdownReviewInput(input, "delivery");

// After registry retirement, deployment and release reviews need frontend metadata.
export function cleanupReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  const phase = Object.getOwnPropertyDescriptor(input, "phase")?.value;
  if (phase === "registry" || phase === "deployments" || phase === "release") {
    return shutdownReviewInput(input, phase);
  }
}
