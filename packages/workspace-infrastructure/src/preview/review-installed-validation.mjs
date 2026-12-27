// Read-only Bun validation review of one installed Workspace preview selected
// by a protected host. Routes strictly validated direct reader inputs to the
// existing migration-target, migration-confirmation, and E2E coverage checks
// without adding a second state machine, writer credentials, or mutations.
import { types } from "node:util";
import {
  hexDigestPattern,
  isObject,
  isString,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { canonicalCoverageFlows } from "../../../../.github/actions/workspace-backend-preview/preview-flow-coverage.mjs";
import { migrationReader } from "../../../../.github/actions/workspace-backend-preview/preview-migration-contract.mjs";
import {
  hasDistinctRequestReaders,
  installedReviewInput,
  isReviewCallback,
  validationReviews,
  trustedReviewRun,
} from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import {
  isGitHubIdString,
  shaPattern,
} from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { inspectRequestedMigration } from "./migrate-requested-preview.mjs";
import { planRequestedPreviewE2E } from "./plan-preview-e2e.mjs";
import { copyRedactedConnection, verifyPreviewMigration } from "./verify-preview-migration.mjs";

const failureReason = (choice) =>
  choice === "coverage" ? "coverage-unverified" : "migration-unverified";

function readReviewChoice(input) {
  if (types.isProxy(input) || !isObject(input)) return;
  const field = Object.getOwnPropertyDescriptor(input, "review");
  if (!field || !field.enumerable || !Object.hasOwn(field, "value")) return;
  if (validationReviews.includes(field.value)) return field.value;
}

function copyMigrationReader(value) {
  const reader = migrationReader(value);
  if (!reader || !isReviewCallback(reader.readSchema)) return;
  return reader;
}

/**
 * Snapshot all strict fields for the selected installed validation choice
 * synchronously before the first await. Rejects malformed shapes, extra or
 * writer fields, dynamic accessors, and Proxies.
 */
function snapshotValidationInput(input, choice) {
  if (types.isProxy(input) || !isObject(input)) return;
  const status = choice === "status";
  const coverage = status || choice === "coverage";
  const hasMigration = status || choice === "migration-confirmation" ||
    (coverage && Object.hasOwn(input, "migration"));
  const fields = [status ? "statusJournalToken" : "review",
    ...(coverage ? ["dispatchJournalToken", "e2eWorkflowId"] : ["direct", "pooled"]),
  ];
  if (hasMigration) fields.push("migration");

  const copy = installedReviewInput(input, fields);
  if (!copy) return;

  const {
    review: _review,
    direct: rawDirect,
    pooled: rawPooled,
    migration: rawMigration,
    dispatchJournalToken,
    statusJournalToken,
    e2eWorkflowId,
    ...options
  } = copy;

  const extraTokens = [];
  if (coverage) {
    if (!isGitHubIdString(e2eWorkflowId)) return;
    extraTokens.push(dispatchJournalToken);
    Object.assign(options, { dispatchJournalToken, e2eWorkflowId });
    if (status) {
      extraTokens.push(statusJournalToken);
      options.statusJournalToken = statusJournalToken;
    }
  } else {
    const direct = copyRedactedConnection(rawDirect);
    const pooled = copyRedactedConnection(rawPooled);
    if (!direct || !pooled) return;
    Object.assign(options, { direct, pooled });
  }
  if (hasMigration) {
    const migration = copyMigrationReader(rawMigration);
    if (!migration) return;
    extraTokens.push(migration.accessToken);
    options.migration = migration;
  }
  return { options, extraTokens };
}

const isValidPrNumber = (value) => Number.isSafeInteger(value) && value > 0;
const isValidSha = (value) => isString(value) && shaPattern.test(value);
const isValidGeneration = (value) =>
  isString(value) && hexDigestPattern.test(value);

function publicationIdentity(result) {
  const { pr_number, head_sha, generation } = result;
  if (isValidPrNumber(pr_number) && isValidSha(head_sha) && isValidGeneration(generation)) {
    return { pr_number, head_sha, generation };
  }
}

// Readiness and migration target checks report the same public fields.
// Keep provider bindings, database details and other proof inside the job.
export function reviewedPublication(result) {
  const { state, flows, run_e2e } = result;
  const identity = publicationIdentity(result);
  if (identity && (state === "observed" || state === "verified") &&
      isString(flows) && typeof run_e2e === "boolean") {
    return { state, ...identity, flows, run_e2e };
  }
}

// A pending decision is shared by coverage planning and verdict review.
// An outstanding failure needs a verdict and cannot be reported as missing.
export function pendingCoverage(result) {
  if (result?.state === "skipped" && result.reason === "no-demand") {
    return { state: "skipped", reason: "no-demand" };
  }
  if (result?.state === "wait") return { state: "wait" };
  if (result?.state === "blocked" && result.reason === "shared-head") {
    return { state: "blocked", reason: "shared-head" };
  }
  if (result?.state === "missing") {
    const selection = canonicalCoverageFlows(result.flows);
    if (selection && selection.kind !== "none") return { state: "missing", flows: result.flows };
  }
}

function validationOutcome(choice, result) {
  const fallback = refuse(failureReason(choice));
  if (result?.state === "skipped" || choice === "coverage") {
    const pending = pendingCoverage(result);
    if (pending) return pending;
  }
  if (choice === "migration-target") {
    if (result?.state !== "verified") return fallback;
    return reviewedPublication(result) ?? fallback;
  }
  if (choice === "migration-confirmation") {
    const identity = result?.state === "confirmed" && publicationIdentity(result);
    return identity ? { state: "confirmed", ...identity } : fallback;
  }
  if (result?.state === "preview-only" || result?.state === "covered") {
    return { state: result.state };
  }
  if (result?.state === "rerun-required" && isString(result.flows)) {
    return { state: "rerun-required", flows: result.flows };
  }
  return fallback;
}

// A verdict review uses the same installed coverage reader. It always
// requires evidence of the migration and its own read-only status ledger.
export function installedValidationReaders(input, choice) {
  const snapshot = snapshotValidationInput(input, choice);
  if (!snapshot) {
    return { refusal: refuse(choice === "status" ? "status-unverified" : failureReason(choice)) };
  }
  const { options, extraTokens } = snapshot;
  const { env } = options;
  if (env.WORKSPACE_PREVIEW_MODE !== "on-demand") return { refusal: refuse("mode-off") };
  if (!hasDistinctRequestReaders(options, extraTokens) || options.e2eWorkflowId === options.workflowId) {
    return { refusal: refuse("controller-unconfigured") };
  }
  if (!trustedReviewRun(env) || (choice === "status" && env.GITHUB_WORKFLOW_SHA === env.HEAD_SHA)) {
    return { refusal: refuse("request-unverified") };
  }
  return { options };
}

async function review(input, choice) {
  const { options, refusal } = installedValidationReaders(input, choice);
  if (refusal) return refusal;
  if (choice === "migration-target") return validationOutcome(choice, await verifyPreviewMigration(options));
  if (choice === "migration-confirmation") return validationOutcome(choice, await inspectRequestedMigration(options));
  return validationOutcome(choice, await planRequestedPreviewE2E(options));
}

/**
 * Strict read-only validation review after the first published Workspace
 * installation. Accepts only an explicit review choice (`"migration-target"`,
 * `"migration-confirmation"`, or `"coverage"`) with exact direct reader
 * fields, routes to the existing verification/planning controllers, and
 * returns only a small advisory result without deployment IDs, connection
 * details, internal errors, or handoffs.
 */
export const reviewInstalledValidation = (input) => {
  const choice = readReviewChoice(input);
  if (!choice) return Promise.resolve(refuse("controller-unconfigured"));
  return review(input, choice).catch(() => refuse(failureReason(choice)));
};
