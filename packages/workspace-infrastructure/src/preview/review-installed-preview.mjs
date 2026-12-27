// Read-only Bun review of one installed Workspace preview selected by a
// protected host. Requires all open-review readers including the binding
// journal reader, an independent plain database pin and the trusted frontend
// transport. Never registers, provisions, migrates, dispatches or writes.
import { types } from "node:util";
import { previewDatabaseSecretIdPattern } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  copyDataFields,
  databaseEndpointPattern,
  isString,
  refuse,
  secretVersionPattern,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { checkProjectQueueAccess } from "../../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { observeReusePreview } from "./inspect-requested-preview.mjs";
import {
  hasDistinctRequestReaders, installedReviewInput, trustedReviewRun, validationReviews,
} from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { reviewInstalledStatus } from "./review-installed-status.mjs";
import { reviewInstalledValidation, reviewedPublication } from "./review-installed-validation.mjs";
import { previewJobReaders } from "./review-preview-job.mjs";
import { requestedPreview } from "./requested-preview.mjs";

const databasePinFields = Object.freeze(["secretId", "version", "endpoint"]);

function copyDatabasePin(value) {
  if (types.isProxy(value)) return;
  const pin = copyDataFields(value, databasePinFields);
  if (!pin) return;
  const { secretId, version, endpoint } = pin;
  if (
    typeof secretId !== "string" ||
    !previewDatabaseSecretIdPattern.test(secretId) ||
    typeof version !== "string" ||
    !secretVersionPattern.test(version) ||
    typeof endpoint !== "string" ||
    !databaseEndpointPattern.test(endpoint)
  ) {
    return;
  }
  return pin;
}

function readinessOutcome(result) {
  if (result?.state === "observed") {
    return reviewedPublication(result) ?? refuse("readiness-unverified");
  }
  if (result?.state === "skipped" && result.reason === "no-demand") {
    return { state: "skipped", reason: "no-demand" };
  }
  return result?.state === "refused" && isString(result.reason)
    ? refuse(result.reason)
    : refuse("readiness-unverified");
}

async function review(input) {
  const snapshot = installedReviewInput(input, ["database"]);
  if (!snapshot) return refuse("readiness-unverified");
  const { database: pin, sendFrontend, ...trusted } = snapshot;
  const database = copyDatabasePin(pin);
  if (!database) return refuse("readiness-unverified");
  if (trusted.env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    return refuse("mode-off");
  }
  if (!hasDistinctRequestReaders(trusted)) {
    return refuse("controller-unconfigured");
  }
  if (!trustedReviewRun(trusted.env)) {
    return refuse("request-unverified");
  }

  const current = await requestedPreview(trusted);
  if (current.state !== "requested") return readinessOutcome(current);
  const { controller, scope, stillRequested } = current;

  const plan = await controller.planRollout();
  if (plan.state === "repository-required") return refuse("rollout-required");
  if (plan.state !== "planned") return readinessOutcome(plan);
  if (plan.action !== "reuse") return refuse("rollout-required");

  const blocked = await checkProjectQueueAccess(scope);
  if (blocked) return readinessOutcome(blocked);

  const result = await observeReusePreview({
    trusted,
    current,
    plan,
    bindDatabase: (prepared) => ({
      ...database,
      neonProjectId: trusted.neonProjectId,
      neonBranchId: prepared.approval.neon_branch_id,
    }),
    sendFrontend,
  });
  if (result.state !== "observed") return readinessOutcome(result);
  return stillRequested() ? readinessOutcome(result) : refuse("request-stale");
}

/**
 * Strict read-only review of one installed Workspace preview around a single
 * frontend GET. Never registers, provisions, migrates or dispatches, and
 * never returns an authorizing handoff or raw diagnostics.
 */
export const reviewInstalledPreview = (input) =>
  review(input).catch(() => refuse("readiness-unverified"));

// Bun only. Each installed review uses the trusted frontend transport and
// the evidence for its own step. The ordinary Node command cannot run it.
export async function reviewInstalledPreviewJob(input, drivers) {
  try {
    const { refusal, review, readers } = previewJobReaders(input, drivers);
    if (refusal) return refusal;
    if (review === "installed") return await reviewInstalledPreview(readers);
    if (review === "status") return await reviewInstalledStatus(readers);
    if (validationReviews.includes(review)) return await reviewInstalledValidation({ review, ...readers });
  } catch {
    return refuse("controller-unconfigured");
  }
  return refuse("controller-unconfigured");
}
