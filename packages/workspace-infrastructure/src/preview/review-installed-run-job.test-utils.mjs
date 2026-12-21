// Synthetic host builders and assertions for `reviewInstalledRunJob`.
// Exercises the real `createCoordinatorConnector` session check, `createPrReader`
// `spawnSync` boundary, read-only metadata transport, and `verifyPreviewE2ERun`.
import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewRunEnvKeys } from "../../../../.github/actions/workspace-backend-preview/active-preview-run.mjs";
import { previewReaderDrivers } from "./review-preview-job.test-utils.mjs";
import { isPreviewMetadataRead, observeTransport } from "./preview-review.test-utils.mjs";
import { reviewInstalledRunJob } from "./review-installed-run-job.mjs";

const leakPattern =
  /synthetic-|stub-|vercel\.app|postgres|projects\/|Bearer|dpl_|br-stub|br-pr-|authorization|private-cause|secret-in-error/i;

const writerRoles = new Set(["state", "container", "grant", "version", "journal"]);

export function expectCleanVerified(result, expected) {
  assert.deepEqual(Object.keys(result).sort(), ["flows", "proof", "state"]);
  assert.deepEqual(result, expected);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
}

export function expectCleanRefusal(result, reason, label) {
  assert.deepEqual(Object.keys(result).sort(), ["reason", "state"], label);
  assert.equal(result.state, "refused", label);
  assert.equal(typeof result.reason, "string", label);
  assert.ok(result.reason.length > 0, label);
  if (reason !== undefined) assert.equal(result.reason, reason, label);
  assert.equal(leakPattern.test(JSON.stringify(result)), false, label);
}

export function assertViewerOnlyRecordReads(record, startIndex) {
  const later = record.calls.slice(startIndex);
  assert.equal(later.some((call) => call.role === "viewer"), true);
  assert.equal(later.every(isPreviewMetadataRead), true);
  assert.equal(later.some((call) => writerRoles.has(call.role)), false);
  assert.deepEqual(record.rejected, []);
}

export function expectZeroIo(calls) {
  assert.deepEqual(calls, {
    sessions: 0,
    closed: 0,
    pull: 0,
    requests: 0,
    probes: 0,
    schemaReads: 0,
  });
}

/**
 * Build exact plain `reviewInstalledRunJob` input and trusted `drivers` from an
 * `activeRun(...)` fixture. Separates `Client`, `request`, `sendFrontend`,
 * `spawnSync`, `direct`, `pooled`, and `readSchema` into `drivers`, and strips
 * `PR_NUMBER`, `HEAD_SHA`, and unused controller tokens from `job`.
 */
export function installedRunHost(work, { sessionRow, readSchemaOverride } = {}) {
  const source = work.verify;
  const transport = observeTransport(source.request);
  const { coordinator, drivers, calls } = previewReaderDrivers(
    { ...source, request: transport.request }, source.inputs.preview_pr, sessionRow,
  );
  Object.assign(calls, { probes: 0, schemaReads: 0 });
  const sendFrontend = (url, init) => {
    calls.probes++;
    return source.sendFrontend(url, init);
  };

  const readSchema = async (permission) => {
    calls.schemaReads += 1;
    if (readSchemaOverride) return readSchemaOverride(permission);
    return source.migration.readSchema(permission);
  };

  const buildJob = () => {
    const env = Object.fromEntries(previewRunEnvKeys.map((key) => [key, source.env[key]]));
    return {
      coordinator: { ...coordinator },
      env,
      inputs: structuredClone(source.inputs),
      credentials: {
        GH_TOKEN: source.credentials.GH_TOKEN,
        VERCEL_CLIENT_ID: source.credentials.VERCEL_CLIENT_ID,
        VERCEL_CLIENT_SECRET: source.credentials.VERCEL_CLIENT_SECRET,
        VERCEL_INSTALLATION_ID: source.credentials.VERCEL_INSTALLATION_ID,
        NEON_API_KEY: source.credentials.NEON_API_KEY,
      },
      workflowId: source.workflowId,
      e2eWorkflowId: source.e2eWorkflowId,
      neonProjectId: source.neonProjectId,
      approvalAccessToken: source.approvalAccessToken,
      sandboxAccessToken: source.sandboxAccessToken,
      changeAccessToken: source.changeAccessToken,
      progressAccessToken: source.progressAccessToken,
      bindingJournalToken: source.bindingJournalToken,
      receiptAccessToken: source.receiptAccessToken,
      dispatchJournalToken: source.dispatchJournalToken,
      migration: {
        plan: {
          plan_digest: source.migration.plan.plan_digest,
          before_digest: source.migration.plan.before_digest,
          after_digest: source.migration.plan.after_digest,
        },
        accessToken: source.migration.accessToken,
      },
    };
  };

  const buildDrivers = () => ({
    ...drivers,
    sendFrontend,
    direct: Redacted.make(Redacted.value(source.direct)),
    pooled: Redacted.make(Redacted.value(source.pooled)),
    readSchema,
  });

  const resetCalls = () => {
    calls.sessions = 0;
    calls.closed = 0;
    calls.pull = 0;
    calls.requests = 0;
    calls.probes = 0;
    calls.schemaReads = 0;
    transport.calls.length = 0;
    transport.writes.length = 0;
  };

  const run = () => reviewInstalledRunJob(buildJob(), buildDrivers());
  const call = (job, drivers) => reviewInstalledRunJob(job, drivers);

  return {
    calls,
    transport,
    buildJob,
    buildDrivers,
    resetCalls,
    run,
    call,
  };
}

export const omitKey = (record, key) => {
  const copy = { ...record };
  delete copy[key];
  return copy;
};
