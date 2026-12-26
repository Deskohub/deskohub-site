// Synthetic deployment confirmation fixtures. Every value is a stub.
import { requestedFor } from "./deployment-request-journal.test-utils.mjs";
import { digest } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The storage generation and digest of the default confirmation's request. */
export const confirmedIntentGeneration = "1700000000000001";
export const confirmedIntentDigest = digest("5");

/** A canonical confirmation for `desired`, fields in canonical order. */
export const confirmationFor = (desired = requestedFor(), overrides = {}) => ({
  schema: "workspace-preview-deployment-confirmation/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  head_ref: desired.branch.head_ref,
  intent_generation: confirmedIntentGeneration,
  intent_digest: confirmedIntentDigest,
  deployment_id: "dpl_requested42",
  deployment_created_at: "2026-12-16T10:11:12.300Z",
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
