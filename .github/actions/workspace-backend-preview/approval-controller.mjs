// Protected main only. This entry point needs a separate writer identity and
// a trusted record of exactly what the reviewer saw. The build controller
// cannot supply either from PR inputs or from its own approval snapshot.
import { isDeepStrictEqual } from "node:util";
import { writePreviewApproval } from "./approval-record-write.mjs";
import { readPreviewLease } from "./branch-lease.mjs";
import { preparePreviewBuild } from "./build-controller.mjs";
import { previewApprovalProposal } from "./approval-proposal.mjs";
import { accessTokenPattern } from "./inventory-evidence.mjs";
import { previewProviderInventory } from "./provider-inventory.mjs";

const refuse = (reason) => ({ state: "refused", reason });

async function record({
  env, requested, credentials, workflowId, request, query, readPr, readDecision, approvalWriterToken,
}) {
  if (typeof query !== "function" || typeof readDecision !== "function" ||
      typeof approvalWriterToken !== "string" || !accessTokenPattern.test(approvalWriterToken)) {
    return refuse("writer-unconfigured");
  }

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
    readLease: (branch) => readPreviewLease({ branch, query }),
  });
  if (context.refusal) return context.refusal;
  if (!isDeepStrictEqual(decision.claim, context.claim) ||
      !isDeepStrictEqual(decision.approval, context.approval)) return refuse("decision-mismatch");

  return writePreviewApproval({
    approval: context.approval, generation: decision.generation, accessToken: approvalWriterToken, request,
    authorize: async () => {
      // No sandbox token here. Only the Vercel and Neon bindings need
      // verification, and the writer token is confined to the record.
      const inventory = previewProviderInventory({
        approvals: context.approvals, credentials: context.credentials, request,
      });
      const { frontend, database } = await inventory.observe(context.desired);
      return frontend.state === "present" && database.state === "present" && await context.stillCurrent();
    },
  });
}

export const recordPreviewApproval = (options) =>
  record(options).catch(() => refuse("decision-unverified"));
