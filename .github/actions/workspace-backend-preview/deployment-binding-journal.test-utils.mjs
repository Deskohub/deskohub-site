// Synthetic preview runtime binding fixtures. Every value is a stub.
import { requestedFor, requestedHead } from "./deployment-request-journal.test-utils.mjs";
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The head of the default binding and its desired environment. */
export const boundHead = requestedHead;
export const boundFor = requestedFor;

/** The storage generation and digest of the default confirmed binding's intent. */
export const bindingIntentGeneration = "1700000000000001";
export const bindingIntentDigest = digest("5");

/** A canonical binding intent for `desired`, fields in canonical order. */
export const bindingIntentFor = (desired = boundFor(), overrides = {}) => ({
  schema: "workspace-preview-runtime-binding/v2",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  head_ref: desired.branch.head_ref,
  vercel_deployment_id: `dpl_bound${desired.resources.pr_number}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${desired.resources.pr_number}`,
  writer_endpoint: digest("2"),
  callback_origin_digest: digest("7"),
  image_digest: `sha256:${digest("1")}`,
  approval_generation: "1680000000000001",
  build_generation: "1690000000000001",
  secret_generation: "1695000000000001",
  binding_digest: digest("3"),
  workflow_id: "321",
  workflow_sha: sha("c"),
  run_id: "9001",
  run_attempt: "1",
  phase: "intent",
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});

/**
 * A canonical confirmed binding for `desired`: the intent's fields with the
 * confirmed phase, then the intent's generation and digest and the digest of
 * the runtime version it confirmed.
 */
export const bindingConfirmedFor = (desired = boundFor(), overrides = {}) => ({
  ...bindingIntentFor(desired, { phase: "confirmed" }),
  intent_generation: bindingIntentGeneration,
  intent_digest: bindingIntentDigest,
  version_digest: digest("6"),
  ...overrides,
});

/** The canonical entry of `phase` for `desired`. */
export const bindingFor = (desired, phase, overrides) =>
  (phase === "intent" ? bindingIntentFor : bindingConfirmedFor)(desired, overrides);
