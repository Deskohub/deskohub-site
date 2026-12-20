// Advise whether a closed approved PR is ready for the existing protected
// verifyClosedPreviewDrain inspection. Read-only, offline, advisory only:
// never authorizes writes, claims verified drain, absence or completed cleanup.
import { isDeepStrictEqual } from "node:util";
import {
  previewQueueTopics,
  previewRecordStack,
} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { requireTrustedContext } from "../../../../.github/actions/workspace-e2e-flows/preview-request.mjs";
import { readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { verifyPreviewRun } from "../../../../.github/actions/workspace-backend-preview/build-authority.mjs";
import { decimalPattern } from "../../../../.github/actions/workspace-backend-preview/build-record.mjs";
import { sampleClosedDrain } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { resolveClosureTarget } from "../../../../.github/actions/workspace-backend-preview/closure-target.mjs";
import { createLeaseReader } from "../../../../.github/actions/workspace-backend-preview/coordinator-reader.mjs";
import { precedesClosure } from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { readConfirmedDrain } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.mjs";
import {
  distinctAccessTokens,
  evidenceDigest,
  hasStringFields,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { checkLease } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { currentBuildApproval } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { closedReviewInput, reviewEnvKeys } from "./preview-review-input.mjs";

const waitReasons = new Set(["build-owned", "queue-draining"]);
const databaseStates = new Set(["present", "absent"]);
const knownSampleRefusals = new Set([
  "controller-unconfigured",
  "controller-unverified",
  "controller-changed",
  "approval-unverified",
  "approval-changed",
  "closure-unverified",
  "closure-changed",
  "database-unverified",
  "build-unverified",
  "build-changed",
  "queues-unverified",
  "queues-changed",
  "grant-state-unverified",
  "grant-state-changed",
  "drain-unverified",
]);

function hasDistinctReaders(snapshot) {
  const {
    approvalAccessToken,
    sandboxAccessToken,
    receiptAccessToken,
    credentials,
  } = snapshot;
  return distinctAccessTokens([
    approvalAccessToken,
    sandboxAccessToken,
    receiptAccessToken,
    credentials.GH_TOKEN,
    credentials.NEON_API_KEY,
  ]);
}

function isTrustedClosureEnv(env) {
  if (!hasStringFields(env, reviewEnvKeys)) return false;
  try {
    requireTrustedContext(env);
  } catch {
    return false;
  }
  return (
    env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_RUN_ATTEMPT === "1" &&
    decimalPattern.test(env.GITHUB_RUN_ID)
  );
}

function alertOutcome(sample) {
  return sample.reason === "database-retired-with-work"
    ? { state: "alert", reason: "database-retired-with-work" }
    : refuse("closure-unverified");
}

function waitOutcome(sample, snapshot) {
  if (
    !waitReasons.has(sample.reason) ||
    typeof sample.merged !== "boolean" ||
    !databaseStates.has(sample.database)
  ) {
    return refuse("closure-unverified");
  }
  return {
    state: "wait",
    reason: sample.reason,
    pr_number: Number(snapshot.env.PR_NUMBER),
    head_sha: snapshot.env.HEAD_SHA,
    merged: sample.merged,
    database: sample.database,
  };
}

function sampleRefusal(sample) {
  const reason = knownSampleRefusals.has(sample?.reason)
    ? sample.reason
    : "closure-unverified";
  return refuse(reason);
}

function allInitialQueuesPresent(queues) {
  return previewQueueTopics.every(
    (topic) => queues?.[topic]?.state === "present"
  );
}

function allEnqueueGrantsWithdrawn(snapshot) {
  return (
    Array.isArray(snapshot.plan?.remove) &&
    snapshot.plan.remove.length === 0 &&
    previewQueueTopics.every((topic) => {
      const value = snapshot.queues?.[topic]?.value;
      return value?.pending === false && value?.enqueuers === "absent";
    })
  );
}

async function isRecordStageIdle(snapshot, desired) {
  try {
    await checkLease({
      request: snapshot.request,
      accessToken: snapshot.sandboxAccessToken,
      state: desired.resources.state,
      now: Date.now,
      stack: previewRecordStack,
    });
    return true;
  } catch {
    return false;
  }
}

function matchesApprovedDrain(stored, snapshot, approval) {
  return (
    stored !== undefined &&
    precedesClosure(stored, snapshot) &&
    stored.receipt.approval_digest === evidenceDigest(approval)
  );
}

async function verifyFinalPin(
  snapshot,
  desired,
  before,
  stored,
  drainSource,
  readLease
) {
  if (!(await isRecordStageIdle(snapshot, desired))) return false;
  if (!isDeepStrictEqual(stored, await readConfirmedDrain(drainSource))) {
    return false;
  }
  const ledgerNow = await readPreviewApprovalRecord({
    request: snapshot.request,
    accessToken: snapshot.approvalAccessToken,
  });
  if (!isDeepStrictEqual(before.record, ledgerNow)) return false;
  const claimNow = await verifyPreviewRun({
    env: snapshot.env,
    desired,
    workflowId: snapshot.workflowId,
    githubToken: snapshot.credentials.GH_TOKEN,
    request: snapshot.request,
    readLease,
  });
  return isDeepStrictEqual(before.claim, claimNow);
}

async function inspectPlannedClosure(context, before, readLease, receiptAccessToken) {
  const desired = resolveClosureTarget({
    record: before.record,
    prNumber: context.env.PR_NUMBER,
    headSha: context.env.HEAD_SHA,
    neonProjectId: context.neonProjectId,
  });
  const approval =
    desired && currentBuildApproval(before.record.approvals, desired);
  if (!desired || !approval) return refuse("approval-unverified");
  if (!allInitialQueuesPresent(before.queues)) {
    return refuse("stage-partly-retired");
  }
  if (!allEnqueueGrantsWithdrawn(before)) {
    return refuse("enqueue-grants-remain");
  }
  if (!(await isRecordStageIdle(context, desired))) {
    return refuse("stage-interrupted");
  }
  const drainSource = {
    desired,
    request: context.request,
    accessToken: receiptAccessToken,
  };
  const stored = await readConfirmedDrain(drainSource);
  if (!matchesApprovedDrain(stored, before, approval)) {
    return refuse("drain-unverified");
  }
  const after = await sampleClosedDrain(context);
  if (after.state === "alert") return alertOutcome(after);
  if (!isDeepStrictEqual(before, after)) return refuse("plan-stale");
  if (
    !(await verifyFinalPin(
      context,
      desired,
      before,
      stored,
      drainSource,
      readLease
    ))
  ) {
    return refuse("plan-stale");
  }
  const { merged, database } = after.closure;
  if (typeof merged !== "boolean" || !databaseStates.has(database)) {
    return refuse("closure-unverified");
  }
  return {
    state: "verify-closed-drain",
    next: "verifyClosedPreviewDrain",
    pr_number: Number(desired.resources.pr_number),
    head_sha: desired.version.head_sha,
    merged,
    database,
  };
}

async function plan(input) {
  const snapshot = closedReviewInput(input);
  if (!snapshot) return refuse("closure-unverified");
  if (snapshot.env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    return refuse("mode-off");
  }
  if (!hasDistinctReaders(snapshot)) return refuse("controller-unconfigured");
  if (!isTrustedClosureEnv(snapshot.env)) return refuse("controller-unverified");
  const readLease = createLeaseReader(snapshot.connectCoordinator);
  if (!readLease) return refuse("controller-unconfigured");

  // Keep the journal reader out of closed-PR and queue inspection.
  const { receiptAccessToken, ...context } = snapshot;
  const before = await sampleClosedDrain(context);
  if (before.state === "alert") return alertOutcome(before);
  if (before.state === "wait") return waitOutcome(before, snapshot);
  if (before.state !== "planned") return sampleRefusal(before);
  return inspectPlannedClosure(context, before, readLease, receiptAccessToken);
}

/**
 * Advisory pre-check before cleanup starts on a closed approved PR.
 * Directs the operator to `verifyClosedPreviewDrain`, reports `wait`,
 * prioritizes `alert`, or returns `refused` when investigation is required.
 */
export const planPreviewClosure = (input) =>
  plan(input).catch(() => refuse("closure-plan-unverified"));
