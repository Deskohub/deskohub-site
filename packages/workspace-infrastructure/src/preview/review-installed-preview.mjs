// Read-only Bun review of one installed Workspace preview selected by a
// protected host. Requires all open-review readers including the binding
// journal reader, an independent plain database pin and the trusted frontend
// transport. Never registers, provisions, migrates, dispatches or writes.
import { types } from "node:util";
import { environmentIdPattern } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import {
  copyDataFields,
  databaseEndpointPattern,
  isObject,
  isString,
  refuse,
  secretVersionPattern,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { checkProjectQueueAccess } from "../../../../.github/actions/workspace-backend-preview/project-grants.mjs";
import { observeReusePreview } from "./inspect-requested-preview.mjs";
import {
  installedReviewFields, openReviewInput, hasDistinctRequestReaders, trustedReviewRun, validationReviews,
} from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { reviewInstalledStatus } from "./review-installed-status.mjs";
import { reviewInstalledValidation } from "./review-installed-validation.mjs";
import { previewJobReaders } from "./review-preview-job.mjs";
import { requestedPreview } from "./requested-preview.mjs";

const databasePinFields = Object.freeze(["secretId", "version", "endpoint"]);
const databaseSecretSuffix = "-database";

function copyDatabasePin(value) {
  if (types.isProxy(value)) return;
  const pin = copyDataFields(value, databasePinFields);
  if (!pin) return;
  const { secretId, version, endpoint } = pin;
  if (
    typeof secretId !== "string" ||
    !secretId.endsWith(databaseSecretSuffix) ||
    !environmentIdPattern.test(secretId.slice(0, -databaseSecretSuffix.length)) ||
    typeof version !== "string" ||
    !secretVersionPattern.test(version) ||
    typeof endpoint !== "string" ||
    !databaseEndpointPattern.test(endpoint)
  ) {
    return;
  }
  return pin;
}

/**
 * Snapshot all strict installed-review fields before the first await.
 * Rejects malformed records, writers, overrides and dynamic accessors.
 */
function snapshotInstalledReviewInput(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  const copy = copyDataFields(input, installedReviewFields);
  if (!copy) return;
  const { database: rawDatabase, sendFrontend, ...readers } = copy;
  if (typeof sendFrontend !== "function" || types.isProxy(sendFrontend)) return;
  const database = copyDatabasePin(rawDatabase);
  if (!database) return;
  const trusted = openReviewInput(readers);
  if (!trusted || !Object.hasOwn(trusted, "bindingJournalToken")) return;
  return { trusted, database, sendFrontend };
}

function fixedOutcome(result) {
  if (result?.state === "observed") {
    const { pr_number, head_sha, generation, flows, run_e2e } = result;
    if (
      typeof pr_number === "number" &&
      isString(head_sha) &&
      isString(generation) &&
      isString(flows) &&
      typeof run_e2e === "boolean"
    ) {
      return { state: "observed", pr_number, head_sha, generation, flows, run_e2e };
    }
    return refuse("readiness-unverified");
  }
  if (result?.state === "skipped" && result.reason === "no-demand") {
    return { state: "skipped", reason: "no-demand" };
  }
  return result?.state === "refused" && isString(result.reason)
    ? refuse(result.reason)
    : refuse("readiness-unverified");
}

async function review(input) {
  const snapshot = snapshotInstalledReviewInput(input);
  if (!snapshot) return refuse("readiness-unverified");
  const { trusted, database, sendFrontend } = snapshot;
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
  if (current.state !== "requested") return fixedOutcome(current);
  const { controller, scope, stillRequested } = current;

  const plan = await controller.planRollout();
  if (plan.state === "repository-required") return refuse("rollout-required");
  if (plan.state !== "planned") return fixedOutcome(plan);
  if (plan.action !== "reuse") return refuse("rollout-required");

  const blocked = await checkProjectQueueAccess(scope);
  if (blocked) return fixedOutcome(blocked);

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
  if (result.state !== "observed") return fixedOutcome(result);
  return stillRequested() ? fixedOutcome(result) : refuse("request-stale");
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
