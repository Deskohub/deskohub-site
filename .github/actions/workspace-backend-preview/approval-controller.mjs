// Protected main only. This entry point needs a separate writer identity and
// a trusted record of exactly what the reviewer saw. The build controller
// cannot supply either from PR inputs or from its own approval snapshot.
import { isDeepStrictEqual } from "node:util";
import { prepareApprovalHandoff, readApprovalHandoff } from "./approval-handoff.mjs";
import { exactApprovalRow, proposedApprovalRecord, readPreviewApprovalRecord } from "./approval-record.mjs";
import { writePreviewApproval } from "./approval-record-write.mjs";
import { buildRecordKey, readBuildRecord } from "./build-record.mjs";
import { arePreviewStagesAbsent, observePreviewStages } from "./preview-state.mjs";
import { unusedRecordKey } from "./record-storage-write.mjs";
import { deploymentSource } from "./confirmed-deployment.mjs";
import { createLeaseReader } from "./coordinator-reader.mjs";
import { preparePreviewBuild, prepareReviewRequest } from "./build-controller.mjs";
import { previewApprovalProposal } from "./approval-proposal.mjs";
import { accessTokenPattern, hasStringFields, refuse } from "./inventory-evidence.mjs";
import { boundedMetadata, previewBindingReader } from "./provider-discovery.mjs";
import { previewProviderInventory } from "./provider-inventory.mjs";

async function reviewedDecision({env, requested, credentials, workflowId, request, readPr, readDecision, readLease}) {
  // Read only after protected-context, named reviewer, lease and live PR
  // checks. Pin the entire decision, including the reviewed generation,
  // across both reads. No stored approval can substitute for a decision.
  const runId = env?.GITHUB_RUN_ID;
  let review;
  const checkReview = (proof) => {
    if (!proof || (review && !isDeepStrictEqual(review, proof))) return false;
    review = proof;
    return true;
  };
  let decision;
  const readApprovals = async () => {
    const proposal = previewApprovalProposal(await readDecision(runId));
    if (!proposal || proposal.comment !== review?.comment ||
        (decision && !isDeepStrictEqual(proposal.decision, decision))) return undefined;
    decision = proposal.decision;
    return [decision.approval];
  };
  const context = await preparePreviewBuild({
    env, requested, credentials, workflowId, request, readPr, readApprovals, checkReview,
    readLease,
  });
  if (context.refusal) return context;
  if (!isDeepStrictEqual(decision.claim, context.claim) ||
      !isDeepStrictEqual(decision.approval, context.approval)) return { refusal: refuse("decision-mismatch") };

  return { context, decision };
}

// A change of head needs the exact same independent review as recording
// the incoming approval. The previous row must remain intact while it
// shuts down, so this check has no writer identity.
export async function reviewedPreviewRequest({
  env, requested, credentials, workflowId, request, connectCoordinator, readPr, output,
}) {
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease) return;
  const readDecision = (runId) => readApprovalHandoff(output, runId);
  const review = await reviewedDecision({
    env, requested, credentials, workflowId, request, readPr, readDecision, readLease,
  });
  if (!review.refusal) return review;
}

// Before the first service stack exists a push may supersede an unused
// approval. A live or interrupted stack needs the outgoing approval to
// identify its workers and drain their tasks. Never erase it here.
async function replaceable(context, writer, sandboxAccessToken, generation, workflowId) {
  const { desired, approval } = context;
  const record = await readPreviewApprovalRecord(writer);
  if (!record || record.generation !== generation) return false;
  const old = record.approvals.find((row) => row.pr_number === approval.pr_number);
  if (!old || isDeepStrictEqual(approval, old)) return true;
  if (typeof sandboxAccessToken !== "string" || !accessTokenPattern.test(sandboxAccessToken) ||
      sandboxAccessToken === writer.accessToken) return false;
  const source = { request: writer.request, accessToken: sandboxAccessToken };
  const sandbox = { ...source, desired };
  const build = async () => {
    const record = await readBuildRecord({ ...sandbox, workflowId });
    if (record) return record.claim === null ? record.generation : undefined;
    const unused = await unusedRecordKey({ ...source, key: buildRecordKey(desired.environment_id) });
    return unused ? "unused" : undefined;
  };
  const empty = async () => arePreviewStagesAbsent(await observePreviewStages(sandbox));
  const before = await build();
  return !!before && await empty() && await context.stillCurrent() &&
    await empty() && before === await build();
}

async function record({ ...options }) {
  const { env, requested, credentials, workflowId, request, connectCoordinator, readPr, readDecision,
    approvalWriterToken, sandboxAccessToken, neonProjectId } = options;
  const discover = previewBindingReader({ credentials, neonProjectId, request });
  if (!discover) return refuse("discovery-unconfigured");
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || typeof readDecision !== "function" ||
      typeof approvalWriterToken !== "string" || !accessTokenPattern.test(approvalWriterToken)) {
    return refuse("writer-unconfigured");
  }

  const review = await reviewedDecision({
    env, requested, credentials, workflowId, request, readPr, readDecision, readLease,
  });
  if (review.refusal) return review.refusal;
  const { context, decision } = review;
  const sameDeployment = await deploymentSource(options, context.desired, context.approval);
  if (!sameDeployment) return refuse("deployment-unverified");
  return writePreviewApproval({
    approval: context.approval, generation: decision.generation, accessToken: approvalWriterToken, request,
    authorize: async () => {
      const current = await discover(context.desired);
      return !!current && bindingKeys.every((key) => current[key] === context.approval[key]) &&
        await replaceable(context, { accessToken: approvalWriterToken, request },
          sandboxAccessToken, decision.generation, workflowId) && await sameDeployment() && await context.stillCurrent();
    },
  });
}

export const recordPreviewApproval = (options) =>
  record(options).catch(() => refuse("decision-unverified"));

// Pass only integration credentials. Neither approval identity can be used
// to inspect build records, queues, registry images or Cloud Run.
async function verifiedBinding({ approvals, credentials, desired }, request) {
  const inventory = previewProviderInventory({ approvals, credentials, request: boundedMetadata(request) });
  const { frontend, database } = await inventory.observe(desired);
  return frontend.state === "present" && database.state === "present";
}

const bindingKeys = ["vercel_deployment_id", "neon_project_id", "neon_branch_id"];

// The protected integration adapter supplies only provider IDs. Derive the
// rest from this run's verified PR, never from dispatch or candidate data.
async function prepare({ ...options }) {
  const { env, requested, credentials, workflowId, request, connectCoordinator, readPr,
    readBinding, approvalAccessToken } = options;
  const readLease = createLeaseReader(connectCoordinator);
  if (!readLease || typeof readBinding !== "function" ||
      typeof approvalAccessToken !== "string" || !accessTokenPattern.test(approvalAccessToken)) {
    return refuse("preparation-unconfigured");
  }
  const context = await prepareReviewRequest({
    env, requested, credentials, workflowId, request, readPr,
    readLease,
  });
  if (context.refusal) return context.refusal;
  const { desired, claim } = context;
  const source = { request, accessToken: approvalAccessToken };
  const before = await readPreviewApprovalRecord(source);
  if (!before) return refuse("record-unverified");

  const candidate = async () => {
    const ids = structuredClone(await readBinding(structuredClone(desired)));
    if (!hasStringFields(ids, bindingKeys)) return undefined;
    return exactApprovalRow({
      ...ids, repository_id: claim.repository_id, pr_number: claim.pr_number,
      head_sha: claim.head_sha, head_ref: desired.branch.head_ref,
    });
  };
  const approval = await candidate();
  if (!approval) return refuse("binding-invalid");
  const { approvals, bytes } = proposedApprovalRecord(before.approvals, approval);
  if (!bytes) return refuse("approval-conflict");
  const sameDeployment = await deploymentSource(options, desired, approval);
  if (!sameDeployment) return refuse("deployment-unverified");
  if (!(await verifiedBinding({ ...context, approvals }, request))) return refuse("binding-unverified");

  if (!isDeepStrictEqual(approval, await candidate()) ||
      !isDeepStrictEqual(before, await readPreviewApprovalRecord(source)) ||
      !await sameDeployment() || !(await context.recheck())) return refuse("proposal-stale");

  const handoff = prepareApprovalHandoff({ claim, generation: before.generation, approval });
  return handoff ? { state: "prepared", ...handoff } : refuse("proposal-invalid");
}

export const preparePreviewApproval = (options) =>
  prepare(options).catch(() => refuse("proposal-unverified"));

// Workflow entry points. Bind discovery here so an injected readBinding or
// readDecision cannot replace either source. The writer rediscovers the
// current binding even if the historical reviewed deployment is still READY.
export async function prepareDiscoveredApproval(options) {
  try {
    const source = { ...options };
    return await prepare({ ...source, readBinding: previewBindingReader(source) });
  } catch {
    return refuse("proposal-unverified");
  }
}

export async function recordPreparedApproval(options) {
  try {
    const { output, ...context } = options;
    return await record({ ...context, readDecision: (runId) => readApprovalHandoff(output, runId) });
  } catch {
    return refuse("decision-unverified");
  }
}
