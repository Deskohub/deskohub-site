// Read-only Bun verdict review of one installed Workspace preview selected by
// a protected host. Verifies the installed coverage proof, confirmed migration,
// outcome evidence, GitHub commit status history, and settled per-head status
// ledger without writer credentials, write callbacks, or mutations.
import { refuse } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { canonicalCoverageFlows } from "../../../../.github/actions/workspace-backend-preview/preview-flow-coverage.mjs";
import {
  confirmedMigration,
  migrationAccess,
} from "../../../../.github/actions/workspace-backend-preview/preview-migration-handoff.mjs";
import { currentPreviewRun, previewRunPermission } from "../../../../.github/actions/workspace-backend-preview/preview-run-permission.mjs";
import { reviewVerifiedStatus } from "../../../../.github/actions/workspace-backend-preview/preview-status-controller.mjs";
import { installedValidationReaders } from "./review-installed-validation.mjs";
import {
  observePreviewCoverage,
  verifyOutcomeEvidence,
} from "./plan-preview-e2e.mjs";

const statusKinds = new Set(["passed", "failed", "skipped-none"]);
const verdictStates = new Set(["covered", "rerun-required", "preview-only"]);

function isValidStatusSelection(kind, flows) {
  if (!statusKinds.has(kind)) return false;
  const parsed = canonicalCoverageFlows(flows);
  return Boolean(parsed && (kind === "skipped-none") === (parsed.kind === "none"));
}

function fixedOutcome(result) {
  if (result?.state === "skipped" && result.reason === "no-demand") {
    return { state: "skipped", reason: "no-demand" };
  }
  if (result?.state === "wait") {
    return { state: "wait" };
  }
  if (result?.state === "blocked" && result.reason === "shared-head") {
    return { state: "blocked", reason: "shared-head" };
  }
  if (result?.state === "missing") {
    const parsed = canonicalCoverageFlows(result.flows);
    if (parsed && parsed.kind !== "none") {
      return { state: "missing", flows: result.flows };
    }
    return refuse("status-unverified");
  }
  if (
    (result?.state === "review-status" || result?.state === "status-confirmed") &&
    isValidStatusSelection(result.kind, result.flows)
  ) {
    return { state: result.state, kind: result.kind, flows: result.flows };
  }
  return refuse("status-unverified");
}

async function review(input) {
  const { options, refusal } = installedValidationReaders(input, "status");
  if (refusal) return refusal;

  const access = migrationAccess(options);
  const { dispatchJournalToken, statusJournalToken } = options;
  const observed = await observePreviewCoverage(options);
  if (!observed) return refuse("status-unverified");
  if (observed.state === "done") return fixedOutcome(observed.result);

  const { proof, reader, history, plan } = observed;
  const { demand, context, publication, generation } = proof;
  const migration = await confirmedMigration({
    access,
    context,
    desired: demand.scope.desired,
    publication,
    generation,
    otherTokens: [dispatchJournalToken, statusJournalToken],
  });
  if (!migration || !(await reader.stillPublished())) {
    return refuse("status-unverified");
  }

  const checked = { ...reader, proof: { ...proof, migration } };
  if (verdictStates.has(plan.state)) {
    return fixedOutcome(
      await reviewVerifiedStatus(checked, history, plan, {
        dispatchJournalToken,
        statusJournalToken,
      })
    );
  }
  if (plan.state === "missing") {
    const permission = previewRunPermission(checked, history, plan.flows);
    const active = currentPreviewRun(
      checked.proof,
      permission,
      dispatchJournalToken,
      statusJournalToken
    );
    if (
      active &&
      (await active()) &&
      (await verifyOutcomeEvidence(
        checked,
        history,
        permission,
        dispatchJournalToken
      )) &&
      (await reader.stillPublished()) &&
      (await active())
    ) {
      return fixedOutcome(plan);
    }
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
