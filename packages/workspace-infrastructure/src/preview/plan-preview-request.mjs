// Select the human review for a requested head using only reader identities.
// A plan grants no authority and carries no handoff to a writer.
import { isDeepStrictEqual } from "node:util";
import { prepareDiscoveredApproval } from "../../../../.github/actions/workspace-backend-preview/approval-controller.mjs";
import { readApprovalHandoff } from "../../../../.github/actions/workspace-backend-preview/approval-handoff.mjs";
import {
  approvalCommentPattern,
  previewApprovalProposal,
} from "../../../../.github/actions/workspace-backend-preview/approval-proposal.mjs";
import { readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { verifyBuildAuthority } from "../../../../.github/actions/workspace-backend-preview/build-authority.mjs";
import { prepareReviewRequest } from "../../../../.github/actions/workspace-backend-preview/build-controller.mjs";
import {
  confirmedDeployment,
  unusedDeployment,
} from "../../../../.github/actions/workspace-backend-preview/confirmed-deployment.mjs";
import { createLeaseReader } from "../../../../.github/actions/workspace-backend-preview/coordinator-reader.mjs";
import { unusedClosureDrain } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.mjs";
import {
  hasExactKeys,
  isObject,
  isString,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { requestableRef } from "../../../../.github/actions/workspace-backend-preview/inventory-scope.mjs";
import { previousPreview } from "../../../../.github/actions/workspace-backend-preview/preview-change-binding.mjs";
import { observePreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { currentBuildApproval } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.mjs";
import { unusedRollout } from "../../../../.github/actions/workspace-backend-preview/published-preview.mjs";
import {
  deploymentConfirmationVersions,
  deploymentRequestVersions,
} from "../../../../.github/actions/workspace-backend-preview/record-storage-history.mjs";
import { prepareFrontendRequest } from "./request-preview-deployment.mjs";
import { requestedPreview } from "./requested-preview.mjs";
import { openReviewInput, hasDistinctRequestReaders } from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";

const proposalKeys = Object.freeze(["state", "comment", "summary"]);

async function readPinnedLedger(snapshot, desired) {
  const ledgerSource = { request: snapshot.request, accessToken: snapshot.approvalAccessToken };
  const ledger = await readPreviewApprovalRecord(ledgerSource);
  if (!ledger) return { refusal: refuse("approval-unverified") };
  const prNumber = desired.resources.pr_number;
  const refConflict = ledger.approvals.some(
    (row) => row.head_ref === desired.branch.head_ref && row.pr_number !== prNumber
  );
  if (refConflict) return { refusal: refuse("approval-unverified") };
  const existingApproval = ledger.approvals.find((row) => row.pr_number === prNumber);
  if (!existingApproval) {
    return Object.hasOwn(snapshot, "bindingJournalToken")
      ? { refusal: refuse("request-unverified") }
      : { ledger, ledgerSource, existingApproval: undefined };
  }
  const sameHead = existingApproval.head_sha === desired.version.head_sha;
  const samePreview = sameHead
    ? currentBuildApproval(ledger.approvals, desired)
    : previousPreview(existingApproval, desired, snapshot.neonProjectId);
  if (!samePreview || existingApproval.neon_project_id !== snapshot.neonProjectId) {
    return { refusal: refuse("approval-unverified") };
  }
  // The initial deployment reader does not verify installed predecessors.
  // Never drop a supplied installation reader to propose a standalone update.
  if (!sameHead && Object.hasOwn(snapshot, "bindingJournalToken")) {
    return { refusal: refuse("frontend-proposal-unverified") };
  }
  return { ledger, ledgerSource, existingApproval };
}

function verifyBindingDecision(prepared, context, confirmedDeploymentId) {
  const { claim, desired, ledger, existingApproval, snapshot } = context;
  if (prepared?.state !== "prepared") return undefined;
  const decision = readApprovalHandoff(prepared.output, claim.run_id);
  const proposal = decision && previewApprovalProposal(decision);
  if (!proposal || proposal.summary !== prepared.summary) return undefined;
  const { approval } = decision;
  const consistent =
    isDeepStrictEqual(decision.claim, claim) &&
    decision.generation === ledger.generation &&
    isDeepStrictEqual(approval, currentBuildApproval([approval], desired)) &&
    approval.neon_project_id === snapshot.neonProjectId &&
    approval.vercel_deployment_id === confirmedDeploymentId &&
    (!existingApproval || approval.neon_branch_id === existingApproval.neon_branch_id);
  return consistent ? { comment: proposal.comment, summary: proposal.summary } : undefined;
}

function isSafeFrontendProposal(proposal) {
  return (
    isObject(proposal) &&
    hasExactKeys(proposal, proposalKeys) &&
    proposal.state === "proposed" &&
    isString(proposal.comment) &&
    approvalCommentPattern.test(proposal.comment) &&
    isString(proposal.summary)
  );
}

async function selectFrontendProposal(context) {
  const { snapshot, demand, desired, existingApproval, journal, stillPinned } = context;
  if (existingApproval?.head_sha === desired.version.head_sha) {
    return refuse("deployment-unverified");
  }
  const proposal = await prepareFrontendRequest(snapshot);
  if (!isSafeFrontendProposal(proposal)) {
    return refuse("frontend-proposal-unverified");
  }
  if (!(await stillPinned(() => unusedDeployment(journal)))) {
    return refuse("plan-stale");
  }
  return {
    state: "request-frontend",
    kind: existingApproval ? "push" : "initial",
    pr_number: demand.requested.pr_number,
    head_sha: demand.requested.head_sha,
    comment: proposal.comment,
    summary: proposal.summary,
  };
}

// Discovery reads only the confirmed deployment and integration. Do not
// carry publication, sandbox or installed-record readers into that adapter.
function discoveryOptions(snapshot, requested) {
  const { env, credentials, workflowId, request, readPr, connectCoordinator,
    neonProjectId, approvalAccessToken, deploymentRequestToken, receiptAccessToken } = snapshot;
  return { env, credentials, requested, workflowId, request, readPr, connectCoordinator,
    neonProjectId, approvalAccessToken, deploymentRequestToken, receiptAccessToken };
}

async function confirmRecordedBinding(context, confirmedDeploymentId, samePair) {
  const { demand, existingApproval, stillPinned } = context;
  if (existingApproval.vercel_deployment_id !== confirmedDeploymentId) {
    return refuse("approval-unverified");
  }
  if (!(await stillPinned(samePair))) return refuse("plan-stale");
  return {
    state: "binding-recorded",
    next: "reviewed-inspection",
    pr_number: demand.requested.pr_number,
    head_sha: demand.requested.head_sha,
  };
}

async function selectConfirmedBinding(context, pair) {
  const { snapshot, demand, desired, existingApproval, journal, stillPinned } = context;
  const confirmedDeploymentId = pair.confirmed.entry.deployment_id;
  const samePair = async () =>
    isDeepStrictEqual(pair, await confirmedDeployment(journal, snapshot.workflowId));

  if (existingApproval?.head_sha === desired.version.head_sha) {
    return confirmRecordedBinding(context, confirmedDeploymentId, samePair);
  }
  if (existingApproval && confirmedDeploymentId === existingApproval.vercel_deployment_id) {
    return refuse("deployment-unverified");
  }

  // The confirmation names only the incoming deployment. Verify that
  // a previous head still has no installed record before advising a change.
  const standalone = async () => !existingApproval || (await observePreviewRecordStage({
    desired, request: snapshot.request, accessToken: snapshot.sandboxAccessToken,
  })) === "absent";
  if (!await standalone()) return refuse("binding-proposal-unverified");
  const prepared = await prepareDiscoveredApproval(
    discoveryOptions(snapshot, demand.requested)
  );
  const verified = verifyBindingDecision(prepared, context, confirmedDeploymentId);
  if (!verified) return refuse("binding-proposal-unverified");
  if (!await stillPinned(async () => await samePair() && await standalone())) return refuse("plan-stale");
  return {
    state: "review-binding",
    kind: existingApproval ? "change" : "initial",
    pr_number: demand.requested.pr_number,
    head_sha: demand.requested.head_sha,
    comment: verified.comment,
    summary: verified.summary,
  };
}

async function verifyControllerReview(snapshot, demand) {
  if (!requestableRef(demand.requested.head_ref)) {
    return { refusal: refuse("controller-unconfigured") };
  }
  const readLease = createLeaseReader(snapshot.connectCoordinator);
  if (!readLease) return { refusal: refuse("controller-unconfigured") };
  const review = await prepareReviewRequest({
    env: snapshot.env,
    requested: demand.requested,
    credentials: snapshot.credentials,
    workflowId: snapshot.workflowId,
    request: snapshot.request,
    readPr: snapshot.readPr,
    readLease,
  });
  if (review.refusal) return review;
  if (review.claim.workflow_sha === review.claim.head_sha) {
    return { refusal: refuse("controller-unverified") };
  }
  if (!demand.stillRequested()) return { refusal: refuse("request-stale") };
  return { ...review, readLease };
}

async function selectDeploymentPlan(context) {
  const { journal, snapshot } = context;
  if (await unusedDeployment(journal)) {
    return selectFrontendProposal(context);
  }
  const pair = await confirmedDeployment(journal, snapshot.workflowId);
  if (!pair) return refuse("deployment-unverified");
  return selectConfirmedBinding(context, pair);
}

async function prepareOpenReview(input, { allowBindingReader = true } = {}) {
  const snapshot = openReviewInput(input);
  if (!snapshot || (!allowBindingReader && Object.hasOwn(snapshot, "bindingJournalToken"))) {
    return { outcome: refuse("request-unverified") };
  }
  if (snapshot.env.WORKSPACE_PREVIEW_MODE !== "on-demand") {
    return { outcome: refuse("mode-off") };
  }

  if (!hasDistinctRequestReaders(snapshot)) {
    return { outcome: refuse("controller-unconfigured") };
  }
  const demand = await requestedPreview(snapshot);
  if (demand.state !== "requested") return { outcome: demand };
  const review = await verifyControllerReview(snapshot, demand);
  if (review.refusal) return { outcome: review.refusal };
  const { desired, claim, readLease } = review;

  const closureOpen = () =>
    unusedClosureDrain({ desired, request: snapshot.request, accessToken: snapshot.receiptAccessToken });
  if (!(await closureOpen())) return { outcome: refuse("closure-unverified") };

  const pinned = await readPinnedLedger(snapshot, desired);
  if (pinned.refusal) return { outcome: pinned.refusal };
  const { ledger, ledgerSource, existingApproval } = pinned;

  const journal = { desired, request: snapshot.request, accessToken: snapshot.deploymentRequestToken };
  const sameRecords = async (checkDeployment) =>
    (await checkDeployment()) &&
    (await closureOpen()) &&
    isDeepStrictEqual(ledger, await readPreviewApprovalRecord(ledgerSource));
  const stillPinned = async (checkDeployment) =>
    (await sameRecords(checkDeployment)) && (await review.recheck()) && demand.stillRequested();
  // A published first image needs a human review as well as an active run.
  const stillReviewed = async (checkDeployment) => {
    if (!(await sameRecords(checkDeployment))) return false;
    const authority = await verifyBuildAuthority({
      env: snapshot.env, desired, workflowId: snapshot.workflowId,
      githubToken: snapshot.credentials.GH_TOKEN, request: snapshot.request, readLease,
    });
    return isDeepStrictEqual(claim, authority) && demand.stillRequested();
  };
  return {
    context: {
      snapshot, demand, desired, claim, ledger, existingApproval, journal, stillPinned, stillReviewed,
    },
  };
}

async function isOriginalFirstDeployment(snapshot, desired, pair) {
  const { request, deploymentRequestToken } = snapshot;
  const head = desired.version.head_sha;
  try {
    const requests = await deploymentRequestVersions(request, deploymentRequestToken, desired.environment_id);
    if (requests?.size !== 1 || requests.get(head) !== pair.requested.generation) return false;
    const confirmations = await deploymentConfirmationVersions(request, deploymentRequestToken, desired.environment_id);
    if (confirmations?.size !== 1 || confirmations.get(head) !== pair.confirmed.generation) return false;
  } catch {
    return false;
  }
  return unusedRollout(snapshot, desired);
}

export async function prepareOriginalFirstDeployment(input) {
  const prepared = await prepareOpenReview(input, { allowBindingReader: false });
  if (prepared.outcome) return { outcome: prepared.outcome };
  const { snapshot, desired, existingApproval, journal } = prepared.context;
  if (existingApproval?.head_sha !== desired.version.head_sha) {
    return { outcome: refuse("approval-unverified") };
  }
  const pair = await confirmedDeployment(journal, snapshot.workflowId);
  if (!pair) return { outcome: refuse("deployment-unverified") };
  const samePair = async () =>
    isDeepStrictEqual(pair, await confirmedDeployment(journal, snapshot.workflowId));
  const binding = await confirmRecordedBinding(
    prepared.context,
    pair.confirmed.entry.deployment_id,
    samePair
  );
  if (binding.state !== "binding-recorded") return { outcome: binding };
  const originalDeployment = async () =>
    (await samePair()) && (await isOriginalFirstDeployment(snapshot, desired, pair));
  if (!(await isOriginalFirstDeployment(snapshot, desired, pair))) {
    return { outcome: refuse("deployment-unverified") };
  }
  return {
    context: {
      ...prepared.context,
      samePair,
      originalDeployment,
    },
  };
}

async function plan(input) {
  const prepared = await prepareOpenReview(input);
  if (prepared.outcome) return prepared.outcome;
  return selectDeploymentPlan(prepared.context);
}

export const planPreviewRequest = (input) =>
  plan(input).catch(() => refuse("request-plan-unverified"));
