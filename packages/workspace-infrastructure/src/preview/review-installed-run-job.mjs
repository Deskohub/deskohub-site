// Read-only Bun job adapter for the protected workspace-e2e run before and
// after the Exercise test job. Snapshots exact plain job data and trusted host
// drivers synchronously, requires the installed binding journal and distinct
// read-only readers, and delegates once to `verifyPreviewE2ERun`.
import { types } from "node:util";
import { previewRunEnvKeys, previewRunEvent } from "../../../../.github/actions/workspace-backend-preview/active-preview-run.mjs";
import { createCoordinatorConnector } from "../../../../.github/actions/workspace-backend-preview/coordinator-connector.mjs";
import {
  copyDataFields,
  hexDigestPattern,
  isObject,
  isPlainData,
  isString,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { createPrReader } from "../../../../.github/actions/workspace-backend-preview/pr-reader.mjs";
import { migrationReader } from "../../../../.github/actions/workspace-backend-preview/preview-migration-contract.mjs";
import { previewProviderCredentialKeys } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import {
  isGitHubIdString,
  projectIdPattern,
} from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { hasDistinctPublicationReaders, isReviewCallback } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { copyRedactedConnection } from "./verify-preview-migration.mjs";
import { verifyPreviewE2ERun } from "./verify-preview-e2e-run.mjs";

const unconfigured = () => refuse("controller-unconfigured");
const unverified = () => refuse("run-unverified");

const jobFields = Object.freeze([
  "coordinator",
  "env",
  "inputs",
  "credentials",
  "workflowId",
  "e2eWorkflowId",
  "neonProjectId",
  "approvalAccessToken",
  "sandboxAccessToken",
  "changeAccessToken",
  "progressAccessToken",
  "bindingJournalToken",
  "receiptAccessToken",
  "dispatchJournalToken",
  "migration",
]);

const driverFields = Object.freeze([
  "Client",
  "request",
  "sendFrontend",
  "spawnSync",
  "direct",
  "pooled",
  "readSchema",
]);

const coordinatorFields = Object.freeze([
  "connectionString",
  "expectedEndpoint",
]);
const migrationDataFields = Object.freeze(["plan", "accessToken"]);

function snapshotRunJob(input, drivers) {
  if (!isPlainData(input) || !isObject(input) || types.isProxy(drivers)) {
    return { refusal: unconfigured() };
  }
  const job = copyDataFields(input, jobFields);
  const host = copyDataFields(drivers, driverFields);
  if (!job || !host) return { refusal: unconfigured() };

  const connection = copyDataFields(job.coordinator, coordinatorFields);
  const rawEnv = copyDataFields(job.env, previewRunEnvKeys);
  const event = rawEnv && previewRunEvent(rawEnv, job.inputs);
  const credentials = copyDataFields(
    job.credentials,
    previewProviderCredentialKeys
  );
  const migrationData = copyDataFields(job.migration, migrationDataFields);
  const direct = copyRedactedConnection(host.direct);
  const pooled = copyRedactedConnection(host.pooled);

  if (
    !connection ||
    !event ||
    !credentials ||
    !migrationData ||
    !direct ||
    !pooled ||
    !isReviewCallback(host.Client) ||
    !isReviewCallback(host.request) ||
    !isReviewCallback(host.sendFrontend) ||
    !isReviewCallback(host.spawnSync) ||
    !isReviewCallback(host.readSchema) ||
    !Object.values(credentials).every(
      (value) => isString(value) && value === value.trim()
    ) ||
    !isGitHubIdString(job.workflowId) ||
    !isGitHubIdString(job.e2eWorkflowId) ||
    job.workflowId === job.e2eWorkflowId ||
    !isString(job.neonProjectId) ||
    !projectIdPattern.test(job.neonProjectId)
  ) {
    return { refusal: unconfigured() };
  }

  const migration = migrationReader({
    ...migrationData,
    readSchema: host.readSchema,
  });
  if (
    !migration ||
    !hasDistinctPublicationReaders(job, [job.dispatchJournalToken, migration.accessToken])
  ) {
    return { refusal: unconfigured() };
  }

  const connectCoordinator = createCoordinatorConnector({
    ...connection,
    Client: host.Client,
  });
  const readPr = createPrReader({
    githubToken: credentials.GH_TOKEN,
    spawnSync: host.spawnSync,
  });
  if (!connectCoordinator || !readPr) return { refusal: unconfigured() };

  if (event.env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    return { refusal: refuse("mode-off") };
  }

  const { coordinator: _coordinator, ...settings } = job;
  return {
    options: {
      ...settings, ...event, credentials, migration, readPr, connectCoordinator,
      request: host.request, sendFrontend: host.sendFrontend, direct, pooled,
    },
  };
}

/**
 * Read-only Bun verification for one active protected `workspace-e2e` run
 * attempt before or after the Exercise test job. Returns only the verifier's
 * `{ state: "verified", flows, proof }` for this exact run attempt or a fixed
 * safe refusal. Never logs, dispatches, migrates, or writes status.
 */
export async function reviewInstalledRunJob(input, drivers) {
  let snapshot;
  try {
    snapshot = snapshotRunJob(input, drivers);
  } catch {
    return unconfigured();
  }
  if (snapshot.refusal) return snapshot.refusal;

  const { options } = snapshot;
  try {
    const result = await verifyPreviewE2ERun(options);
    if (
      isObject(result) &&
      result.state === "verified" &&
      result.flows === options.inputs.flows &&
      isString(result.proof) &&
      hexDigestPattern.test(result.proof)
    ) {
      // readPreviewRun binds the proof to the confirmed dispatch and this attempt.
      return { state: "verified", flows: result.flows, proof: result.proof };
    }
  } catch {
    // Do not surface raw provider responses, connection details, or errors.
  }
  return unverified();
}
