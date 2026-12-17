// Synthetic preview change fixtures. Every value is a stub.
import { desiredFor, digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The incoming head of the default change; the outgoing head is `sha("a")`. */
export const incomingHead = sha("b");
export const outgoingHead = sha("a");

/** The desired environment of PR `prNumber` at the incoming `headSha`. */
export const incomingFor = (prNumber = 42, headSha = incomingHead) => desiredFor(prNumber, headSha);

/** A canonical change of `desired` from the outgoing head, fields in canonical order. */
export const changeFor = (desired = incomingFor(), overrides = {}) => ({
  schema: "workspace-preview-change/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  head_ref: desired.branch.head_ref,
  vercel_deployment_id: `dpl_incoming${desired.resources.pr_number}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${desired.resources.pr_number}`,
  previous_head_sha: outgoingHead,
  previous_deployment_id: `dpl_outgoing${desired.resources.pr_number}`,
  previous_image_digest: `sha256:${digest("1")}`,
  writer_endpoint: digest("2"),
  approval_generation: "1680000000000001",
  build_generation: "1690000000000001",
  previous_digest: digest("3"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});

/**
 * A canonical successive change of `desired`: the original fields under the
 * successive schema, then the previous publication digest.
 */
export const successiveChangeFor = (desired = incomingFor(), overrides = {}) => ({
  ...changeFor(desired, { schema: "workspace-preview-change/v2" }),
  previous_publication_digest: digest("5"),
  ...overrides,
});
