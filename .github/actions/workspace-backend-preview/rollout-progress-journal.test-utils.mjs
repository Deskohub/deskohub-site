// Synthetic rollout progress fixtures. Every value is a stub.
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { incomingFor } from "./preview-change-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The generation of the change every default record belongs to. */
export const changeGeneration = "1710000000000001";

/**
 * A canonical record of `step` of the rollout to the head `desired` names,
 * fields in canonical order. Only the image step starts at the change's own
 * generation; every later step follows the step before it.
 */
export const progressFor = (desired = incomingFor(), step = "image", overrides = {}) => ({
  schema: "workspace-preview-rollout/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  step,
  change_generation: changeGeneration,
  previous_generation: step === "image" ? changeGeneration : "1710000000000002",
  build_generation: "1690000000000001",
  change_digest: digest("4"),
  before_digest: digest("5"),
  after_digest: digest("6"),
  image_digest: `sha256:${digest("7")}`,
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...(step === "publishing" ? {identity_digest:digest("a"),stage_digest:digest("b")} : {}),
  ...overrides,
});
