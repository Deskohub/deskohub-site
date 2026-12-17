// Synthetic approval release fixtures. Every value is a stub.
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

export const environmentFor = (prNumber) => previewEnvironmentId({ repositoryId, prNumber });

/** A canonical release of PR `prNumber`'s approval at head `a…`, fields in canonical order. */
export const releaseFor = (prNumber = "42", overrides = {}) => ({
  schema: "workspace-preview-approval-release/v1",
  repository_id: String(repositoryId),
  pr_number: prNumber,
  environment_id: environmentFor(prNumber),
  head_sha: sha("a"),
  head_ref: `feat/pr-${prNumber}`,
  vercel_deployment_id: `dpl_stub${prNumber}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${prNumber}`,
  approval_generation: "1680000000000001",
  build_generation: "1690000000000001",
  cloud_generation: "1690000000000002",
  plan_generation: "1690000000000003",
  cleanup_digest: digest("1"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  closed_at: "2026-12-16T10:11:12Z",
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});
