// Synthetic E2E status intent fixtures. Every value is a stub.
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import {
  coverageTargetFor,
  dispatchedFor,
  dispatchedHead,
  historyDigest,
  runtimeGeneration,
} from "./preview-dispatch-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The head of the default status intent and the desired environment of PR `prNumber` at `headSha` on `headRef`. */
export const statusHead = dispatchedHead;
export const statusDesiredFor = dispatchedFor;
export { coverageTargetFor, historyDigest, runtimeGeneration };

/** The pre-POST commit status history digest and outcome evidence digest of the default status intent. */
export const beforeDigest = digest("6");
export const evidenceDigest = digest("9");

/** A canonical status intent for `desired` at `target` and `before`, fields in canonical order. */
export const statusIntentFor = (
  desired = statusDesiredFor(),
  overrides = {},
  target = coverageTargetFor(desired),
  before = beforeDigest,
) => ({
  schema: "workspace-preview-status/v1",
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
  flows: "checkout-office,payments,admin",
  history_digest: historyDigest,
  publication_digest: digest("8"),
  kind: "passed",
  evidence_digest: evidenceDigest,
  before_digest: before,
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
