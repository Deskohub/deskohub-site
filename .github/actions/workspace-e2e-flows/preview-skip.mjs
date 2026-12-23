// @ts-check
// PR sync and a separately verified manual preview share the same rules
// for preserving unresolved tests when the PR requests no flows.
export const INVALID_FLOWS_DESCRIPTION =
  "Invalid or missing ## E2E flows in PR description; list valid flows, all, or none";
export const DEPLOYMENT_UNAVAILABLE_DESCRIPTION =
  "Vercel preview deployment state could not be verified; re-run the failed jobs";
export const PR_UNAVAILABLE_DESCRIPTION =
  "Workspace E2E could not verify PR state; re-run the failed jobs";
export const STATUSES_UNAVAILABLE_DESCRIPTION =
  "Workspace E2E could not verify commit statuses; re-run the failed jobs";
export const RACE_FAILURE_DESCRIPTION =
  "Workspace E2E status raced with concurrent updates; re-run this check";
export const WAITING_FOR_PREVIEW_DESCRIPTION =
  "Waiting for Vercel preview to resolve E2E";
export const BACKEND_PREVIEW_CLASSIFICATION_UNAVAILABLE =
  "Workspace E2E could not verify backend preview eligibility";
export const ON_DEMAND_FLOWS_PREVIEW_REQUIRED =
  "No Workspace preview for these E2E flows; deploy its Workspace preview or set flows to none";
export const ON_DEMAND_LABEL_PREVIEW_REQUIRED =
  "workspace-preview label requests a preview; deploy its Workspace preview or remove the label";

// Failures that only describe mutable PR metadata, lookup errors or an earlier
// on-demand decision. Anything else on top of the head keeps an on-demand
// skip from replacing it.
const ON_DEMAND_REPLACEABLE_FAILURES = new Set([
  BACKEND_PREVIEW_CLASSIFICATION_UNAVAILABLE,
  INVALID_FLOWS_DESCRIPTION,
  DEPLOYMENT_UNAVAILABLE_DESCRIPTION,
  PR_UNAVAILABLE_DESCRIPTION,
  STATUSES_UNAVAILABLE_DESCRIPTION,
  RACE_FAILURE_DESCRIPTION,
  ON_DEMAND_FLOWS_PREVIEW_REQUIRED,
  ON_DEMAND_LABEL_PREVIEW_REQUIRED,
]);

/**
 * True when head history holds a run result, an active run, or a failure an
 * on-demand `none` skip must not replace.
 * @param {import("./flows.mjs").CommitStatusFlowSummary} summary
 */
export const hasOnDemandSkipBlocker = (summary) =>
  summary.activeRuns.length > 0 ||
  summary.runningFlows.length > 0 ||
  summary.failedFlows.length > 0 ||
  ["running", "failed", "partial"].includes(summary.latestRunKind) ||
  ((summary.latestState === "failure" || summary.latestState === "error") &&
    !ON_DEMAND_REPLACEABLE_FAILURES.has(summary.latestDescription));
