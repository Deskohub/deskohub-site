// Advisory only. This command never consumes a resolver output, contacts a
// preview service, writes job outputs or starts provisioning.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { types } from "node:util";
import { refuse } from "../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewProviderCredentialKeys } from "../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import { reviewEnvKeys, closureCredentials } from "../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { isOpenPreviewReview, reviewPreviewJob } from "../src/preview/review-preview-job.mjs";

const fields = {
  workflowId: "WORKSPACE_PREVIEW_WORKFLOW_ID",
  neonProjectId: "WORKSPACE_PREVIEW_NEON_PROJECT_ID",
  approvalAccessToken: "WORKSPACE_PREVIEW_APPROVAL_READER",
  sandboxAccessToken: "WORKSPACE_PREVIEW_SANDBOX_READER",
  receiptAccessToken: "WORKSPACE_PREVIEW_DRAIN_READER",
};
const coordinator = {
  connectionString: "WORKSPACE_PREVIEW_COORDINATOR_URL",
  expectedEndpoint: "WORKSPACE_PREVIEW_COORDINATOR_ENDPOINT",
};
const requestEnvNames = {
  deploymentRequestToken: "WORKSPACE_PREVIEW_DEPLOYMENT_READER",
  changeAccessToken: "WORKSPACE_PREVIEW_CHANGE_READER",
  progressAccessToken: "WORKSPACE_PREVIEW_PROGRESS_READER",
};
const installedReader = "WORKSPACE_PREVIEW_BINDING_READER";
const settledStates = new Set([
  "request-frontend",
  "review-binding",
  "binding-recorded",
  "build-record-required",
  "repository-required",
  "image-required",
  "initial-provision-required",
  "verify-closed-drain",
]);
const unconfigured = () => refuse("controller-unconfigured");

function readJob(review, source) {
  const values = { ...fields };
  const open = isOpenPreviewReview(review);
  const names = open ? previewProviderCredentialKeys : closureCredentials;
  if (open) {
    Object.assign(values, requestEnvNames);
    if (review === "request" && Object.hasOwn(source, installedReader)) {
      values.bindingJournalToken = installedReader;
    }
  }

  // Read only explicitly mapped fields, even on a runner with unrelated
  // variables. An extra preview credential cannot select another role.
  const allowed = new Set([...reviewEnvKeys, ...names, ...Object.values(values), ...Object.values(coordinator)]);
  for (const key of Object.getOwnPropertyNames(source)) {
    if ((key.startsWith("WORKSPACE_PREVIEW_") || previewProviderCredentialKeys.includes(key)) && !allowed.has(key)) {
      return undefined;
    }
  }
  const selected = new Map();
  for (const key of allowed) {
    const field = Object.getOwnPropertyDescriptor(source, key);
    if (!field?.enumerable || typeof field.value !== "string" || field.value.length === 0) return undefined;
    selected.set(key, field.value);
  }
  const pick = keys => Object.fromEntries(keys.map(key => [key, selected.get(key)]));
  const map = fields => Object.fromEntries(Object.entries(fields).map(([field, key]) => [field, selected.get(key)]));
  return { review, env: pick(reviewEnvKeys), credentials: pick(names), coordinator: map(coordinator), ...map(values) };
}

export function previewReviewExitCode(result) {
  const settled = settledStates.has(result?.state);
  return settled || (result?.state === "skipped" && result?.reason === "no-demand") ? 0 : 1;
}

export async function runPreviewReview(argv, source, drivers) {
  try {
    if (argv.length !== 1 || (argv[0] !== "closure" && !isOpenPreviewReview(argv[0])) || types.isProxy(source)) return unconfigured();
    if (Object.getOwnPropertyDescriptor(source, "WORKSPACE_PREVIEW_MODE")?.value !== "on-demand") return refuse("mode-off");
    const job = readJob(argv[0], source);
    if (!job) return unconfigured();
    return await reviewPreviewJob(job, drivers);
  } catch {
    return unconfigured();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { Client } = await import("pg");
  const args = process.argv.slice(2);
  const result = await runPreviewReview(args, process.env, {
    Client,
    request: fetch,
    ...(isOpenPreviewReview(args[0]) && { spawnSync }),
  });
  process.stdout.write(JSON.stringify(result) + "\n");
  if (previewReviewExitCode(result) !== 0) process.exitCode = 1;
}
