// Read-only Bun validation review of one installed Workspace preview selected
// by a protected host. Routes strictly validated direct reader inputs to the
// existing migration-target, migration-confirmation, and E2E coverage checks
// without adding a second state machine, writer credentials, or mutations.
import { types } from "node:util";
import {
  copyDataFields,
  hexDigestPattern,
  isObject,
  isString,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { migrationReader } from "../../../../.github/actions/workspace-backend-preview/preview-migration-contract.mjs";
import {
  hasDistinctRequestReaders,
  installedReaderFields,
  validationReviews,
  openReviewInput,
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
  if (!reader || types.isProxy(reader.readSchema)) return;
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
  const fields = [...installedReaderFields, status ? "statusJournalToken" : "review",
    ...(coverage ? ["dispatchJournalToken", "e2eWorkflowId"] : ["direct", "pooled"]),
  ];
  if (hasMigration) fields.push("migration");

  const copy = copyDataFields(input, fields);
  if (!copy) return;

  const {
    review: _review,
    sendFrontend,
    direct: rawDirect,
    pooled: rawPooled,
    migration: rawMigration,
    dispatchJournalToken,
    statusJournalToken,
    e2eWorkflowId,
    ...readers
  } = copy;

  if (typeof sendFrontend !== "function" || types.isProxy(sendFrontend)) return;
  const trusted = openReviewInput(readers);
  if (!trusted || !Object.hasOwn(trusted, "bindingJournalToken")) return;

  const extraTokens = [];
  const options = { ...trusted, sendFrontend };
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

function fixedOutcome(choice, result) {
  const fallback = failureReason(choice);
  if (result?.state === "skipped" && result.reason === "no-demand") {
    return { state: "skipped", reason: "no-demand" };
  }
  if (choice === "migration-target") {
    if (
      result?.state === "verified" &&
      isValidPrNumber(result.pr_number) &&
      isValidSha(result.head_sha) &&
      isValidGeneration(result.generation) &&
      isString(result.flows) &&
      typeof result.run_e2e === "boolean"
    ) {
      return {
        state: "verified",
        pr_number: result.pr_number,
        head_sha: result.head_sha,
        generation: result.generation,
        flows: result.flows,
        run_e2e: result.run_e2e,
      };
    }
    return refuse(fallback);
  }
  if (choice === "migration-confirmation") {
    if (
      result?.state === "confirmed" &&
      isValidPrNumber(result.pr_number) &&
      isValidSha(result.head_sha) &&
      isValidGeneration(result.generation)
    ) {
      return {
        state: "confirmed",
        pr_number: result.pr_number,
        head_sha: result.head_sha,
        generation: result.generation,
      };
    }
    return refuse(fallback);
  }
  if (
    result?.state === "preview-only" ||
    result?.state === "wait" ||
    result?.state === "covered"
  ) {
    return { state: result.state };
  }
  if (result?.state === "blocked" && result.reason === "shared-head") {
    return { state: "blocked", reason: "shared-head" };
  }
  if (
    (result?.state === "missing" || result?.state === "rerun-required") &&
    isString(result.flows)
  ) {
    return { state: result.state, flows: result.flows };
  }
  return refuse(fallback);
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
  if (choice === "migration-target") return fixedOutcome(choice, await verifyPreviewMigration(options));
  if (choice === "migration-confirmation") return fixedOutcome(choice, await inspectRequestedMigration(options));
  return fixedOutcome(choice, await planRequestedPreviewE2E(options));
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
