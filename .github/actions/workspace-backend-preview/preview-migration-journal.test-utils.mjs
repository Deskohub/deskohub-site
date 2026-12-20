// Synthetic preview migration fixtures. Every value is a stub.
import { requestedFor, requestedHead } from "./deployment-request-journal.test-utils.mjs";
import { digest, sha } from "./drain-receipt.test-utils.mjs";
import { repositoryId } from "./target.mjs";

/** The head of the default migration and its desired environment. */
export const migratedHead = requestedHead;
export const migratedFor = requestedFor;

/** The storage generation and digest of the default confirmed migration's intent. */
export const migrationIntentGeneration = "1700000000000001";
export const migrationIntentDigest = digest("5");

/** A canonical migration intent for `desired`, fields in canonical order. */
export const migrationIntentFor = (desired = migratedFor(), overrides = {}) => ({
  schema: "workspace-preview-migration/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  head_ref: desired.branch.head_ref,
  vercel_deployment_id: `dpl_migrated${desired.resources.pr_number}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${desired.resources.pr_number}`,
  writer_endpoint: digest("2"),
  image_digest: `sha256:${digest("1")}`,
  approval_generation: "1680000000000001",
  build_generation: "1690000000000001",
  plan_digest: digest("3"),
  before_digest: digest("4"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});

/**
 * A canonical confirmed migration for `desired`: the intent's fields, then the
 * intent's generation and digest and the schema digest after the migration.
 */
export const migrationConfirmedFor = (desired = migratedFor(), overrides = {}) => ({
  ...migrationIntentFor(desired),
  intent_generation: migrationIntentGeneration,
  intent_digest: migrationIntentDigest,
  after_digest: digest("6"),
  ...overrides,
});

/** The canonical entry of `phase` for `desired`. */
export const migrationFor = (desired, phase, overrides) =>
  (phase === "intent" ? migrationIntentFor : migrationConfirmedFor)(desired, overrides);
