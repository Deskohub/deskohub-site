// Synthetic deployment request fixtures. Every value is a stub.
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The requested head of the default request. */
export const requestedHead = sha("b");

/** The desired environment of PR `prNumber` at `headSha` on `headRef`. */
export const requestedFor = (prNumber = 42, headSha = requestedHead, headRef = `feat/pr-${prNumber}`) =>
  desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: prNumber, head_sha: headSha, head_ref: headRef });

/** A canonical request for `desired`, fields in canonical order. */
export const requestFor = (desired = requestedFor(), overrides = {}) => ({
  schema: "workspace-preview-deployment-request/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  head_ref: desired.branch.head_ref,
  approval_generation: "1680000000000001",
  inventory_digest: digest("d"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
