// Synthetic E2E run start fixtures. Every value is a stub.
import { digest } from "./drain-receipt.test-utils.mjs";
import { coverageTargetFor, dispatchedFor, historyDigest } from "./preview-dispatch-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The GitHub E2E run ID of the default start. */
export const startedRunId = "424242";

/** The storage generation and digest of the default start's dispatch intent. */
export const intentGeneration = "1700000000000001";
export const intentDigest = digest("5");

/** A canonical run start for `desired` at `target` and `runId`, fields in canonical order. */
export const runStartFor = (desired = dispatchedFor(), overrides = {}, target = coverageTargetFor(desired), runId = startedRunId) => ({
  schema: "workspace-preview-run-start/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  deployment_id: target.deployment_id,
  generation: target.generation,
  e2e_run_id: runId,
  history_digest: historyDigest,
  intent_generation: intentGeneration,
  intent_digest: intentDigest,
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
