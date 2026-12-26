// Synthetic E2E status receipt and ledger fixtures. Every value is a stub.
import { digest } from "./drain-receipt.test-utils.mjs";
import { evidenceDigest as hashEvidence } from "./inventory-evidence.mjs";
import {
  beforeDigest,
  coverageTargetFor,
  statusDesiredFor,
  statusHead,
  statusIntentFor,
} from "./preview-status-journal.test-utils.mjs";
import { repository, repositoryId } from "./target.mjs";

export { beforeDigest, coverageTargetFor, statusDesiredFor, statusHead, statusIntentFor };

export const intentGeneration = "1700000000000001";
export const statusId = "5000000001";

/** A normalized public GitHub commit status matching `preview-commit-status.mjs`. */
export const publicStatusFor = (overrides = {}) => ({
  id: statusId,
  state: "success",
  description: "Protected preview E2E passed (checkout-office,payments,admin)",
  target_url: `https://github.com/${repository}/actions/runs/9001`,
  ...overrides,
});

export const statusDigestFor = (status = publicStatusFor()) => hashEvidence(status);
export const intentDigestFor = (intent = statusIntentFor()) => hashEvidence(intent);

/** A canonical status receipt for `desired` at `target` and `before`, fields in canonical order. */
export const statusReceiptFor = (
  desired = statusDesiredFor(),
  overrides = {},
  {
    target = coverageTargetFor(desired),
    before = beforeDigest,
    intent = statusIntentFor(desired, {}, target, before),
    intentGen = intentGeneration,
    status = publicStatusFor(),
  } = {},
) => ({
  schema: "workspace-preview-status-receipt/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_ref: desired.branch.head_ref,
  head_sha: desired.version.head_sha,
  deployment_id: target.deployment_id,
  generation: target.generation,
  before_digest: before,
  intent_generation: intentGen,
  intent_digest: hashEvidence(intent),
  status_id: status.id,
  status_digest: hashEvidence(status),
  observed_at: "2026-12-16T10:11:12.529Z",
  ...overrides,
});

/** Deterministic 64-hex lowercase digest for index `n` (0..999). */
export const numberedDigest = (n) => String(n).padStart(64, "0");

export { digest };
