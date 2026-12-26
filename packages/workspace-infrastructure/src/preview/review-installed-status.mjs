// Read-only Bun verdict review of one installed Workspace preview selected by
// a protected host. Verifies the installed coverage proof, confirmed migration,
// outcome evidence, GitHub commit status history, and settled per-head status
// ledger without writer credentials, write callbacks, or mutations.
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { canonicalCoverageFlows } from "../../../../.github/actions/workspace-backend-preview/preview-flow-coverage.mjs";
import { inspectPreviewE2EStatus } from "./plan-preview-e2e.mjs";
import { installedValidationReaders, pendingCoverage } from "./review-installed-validation.mjs";

const statusKinds = new Set(["passed", "failed", "skipped-none"]);

function isValidStatusSelection(kind, flows) {
  if (!statusKinds.has(kind)) return false;
  const parsed = canonicalCoverageFlows(flows);
  return Boolean(parsed && (kind === "skipped-none") === (parsed.kind === "none"));
}

async function review(input) {
  const { options, refusal } = installedValidationReaders(input, "status");
  if (refusal) return refusal;
  const result = await inspectPreviewE2EStatus(options);
  const pending = pendingCoverage(result);
  if (pending) return pending;
  if (
    (result?.state === "review-status" || result?.state === "status-confirmed") &&
    isValidStatusSelection(result.kind, result.flows)
  ) {
    return { state: result.state, kind: result.kind, flows: result.flows };
  }
  return refuse("status-unverified");
}

/**
 * Strict read-only verdict review of one installed Workspace preview under a
 * current approved on-demand controller. Never writes statuses, claims,
 * intents, or receipts, never dispatches, and never accepts write callbacks or
 * previously produced results.
 */
export const reviewInstalledStatus = (input) =>
  review(input).catch(() => refuse("status-unverified"));
