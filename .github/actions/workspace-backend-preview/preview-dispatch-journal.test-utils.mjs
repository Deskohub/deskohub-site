// Synthetic E2E dispatch intent fixtures. Every value is a stub.
import { requestedFor, requestedHead } from "./deployment-request-journal.test-utils.mjs";
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The head of the default dispatch and the desired environment of PR `prNumber` at `headSha` on `headRef`. */
export const dispatchedHead = requestedHead;
export const dispatchedFor = requestedFor;

/** The runtime generation and run history digest of the default dispatch. */
export const runtimeGeneration = digest("e");
export const historyDigest = digest("7");

/** The five-string coverage target of `desired`'s live deployment. */
export const coverageTargetFor = (desired = dispatchedFor(), overrides = {}) => ({
  environment_id: desired.environment_id,
  pr_number: desired.resources.pr_number,
  head_sha: desired.version.head_sha,
  deployment_id: `dpl_preview${desired.resources.pr_number}`,
  generation: runtimeGeneration,
  ...overrides,
});

/** A canonical dispatch intent for `desired` at `target` and `history`, fields in canonical order. */
export const dispatchFor = (desired = dispatchedFor(), overrides = {}, target = coverageTargetFor(desired), history = historyDigest) => ({
  schema: "workspace-preview-dispatch/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_ref: desired.branch.head_ref,
  head_sha: desired.version.head_sha,
  deployment_id: target.deployment_id,
  generation: target.generation,
  approval_generation: "1680000000000001",
  workflow_id: "321",
  controller_sha: sha("c"),
  run_id: "9001",
  run_attempt: "1",
  e2e_workflow_id: "654",
  requested_flows: "checkout-office,payments,admin",
  flows: "payments,admin",
  history_digest: history,
  publication_digest: digest("8"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
