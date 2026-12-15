// Human-reviewable proposal of one Workspace preview approval decision.
//
// `previewApprovalProposal(decision)` takes the exact `{ claim, generation,
// approval }` decision the approval controller pins, and returns:
// - `decision`: a fresh canonical copy, keys in fixed order;
// - `comment`: `workspace-preview-v1 sha256:<64 lowercase hex>`, a
//   domain-separated SHA-256 over every field of that decision in fixed
//   order, which a reviewer posts to approve exactly this decision;
// - `summary`: plain text naming every field and the exact comment.
//
// Any doubt returns `undefined`: extra or missing keys, a non-string field, a
// value outside its strict pattern, a claim that is not the first attempt of
// a run of this repository, a workflow SHA equal to the head SHA, or an
// approval that does not bind the claimed PR, head and canonical environment.
// Every value is checked against a pattern that admits no whitespace, markup
// or shell metacharacters before it enters the digest or the summary. No
// network calls, CLI entry point or credentials. Git validates branch names locally.
import { createHash } from "node:crypto";
import {
  desiredPreviewEnvironment,
  environmentIdPattern,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { hasExactKeys, hasStringFields, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired, claimKeys } from "./inventory-scope.mjs";
import { prNumberPattern, repositoryId, shaPattern } from "./target.mjs";

export const approvalProposalDomain = "deskohub/workspace-preview-approval-proposal/v1";
export { approvalCommentPattern } from "./target.mjs";

const decisionKeys = ["claim", "generation", "approval"];
const workflowRuns = "https://github.com/Deskohub/deskohub-site/actions/runs";

/** A fresh copy of `value` with exactly `keys`, in that order. */
const ordered = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));

/** The claim of this repository's first run attempt, or `undefined`. */
const readClaim = (claim) => {
  if (!hasStringFields(claim, claimKeys)) return undefined;
  const valid =
    claim.repository_id === String(repositoryId) &&
    environmentIdPattern.test(claim.environment_id) &&
    prNumberPattern.test(claim.pr_number) &&
    decimalPattern.test(claim.workflow_id) &&
    decimalPattern.test(claim.run_id) &&
    claim.run_attempt === "1" &&
    shaPattern.test(claim.workflow_sha) &&
    shaPattern.test(claim.head_sha) &&
    // The controller runs trusted main, never the candidate head.
    claim.workflow_sha !== claim.head_sha;
  return valid ? ordered(claim, claimKeys) : undefined;
};

/** The canonical desired environment the claim and approval both name. */
const desiredOf = (claim, approval) => {
  try {
    return canonicalDesired(
      desiredPreviewEnvironment({
        repository_id: claim.repository_id,
        pr_number: claim.pr_number,
        head_sha: claim.head_sha,
        head_ref: approval.head_ref,
      })
    );
  } catch {
    return undefined;
  }
};

/** Every field of the decision, labelled, in fixed order. */
const fieldsOf = ({ claim, generation, approval }) => [
  ["generation", generation],
  ...claimKeys.map((key) => [`claim.${key}`, claim[key]]),
  ...approvalKeys.map((key) => [`approval.${key}`, approval[key]]),
];

/** The approval comment of one canonical decision. */
const commentOf = (fields) => {
  const digest = createHash("sha256")
    .update(`${approvalProposalDomain}\n`)
    .update(JSON.stringify(fields))
    .digest("hex");
  return `workspace-preview-v1 sha256:${digest}`;
};

const summaryOf = (decision, comment) => {
  const { claim, generation, approval } = decision;
  return [
    "Workspace preview approval proposal",
    "",
    `Repository ID:          ${claim.repository_id}`,
    `Pull request:           #${claim.pr_number}`,
    `Environment ID:         ${claim.environment_id}`,
    `Workflow ID:            ${claim.workflow_id}`,
    `Workflow run:           ${claim.run_id} (attempt ${claim.run_attempt})`,
    `Workflow run URL:       ${workflowRuns}/${claim.run_id}/attempts/${claim.run_attempt}`,
    `Workflow SHA (main):    ${claim.workflow_sha}`,
    `Head SHA (PR):          ${claim.head_sha}`,
    `Head ref:               ${approval.head_ref}`,
    `Vercel deployment ID:   ${approval.vercel_deployment_id}`,
    `Neon project ID:        ${approval.neon_project_id}`,
    `Neon branch ID:         ${approval.neon_branch_id}`,
    `Approval generation:    ${generation}`,
    "",
    "To approve, paste this exact line in the workspace-backend-preview environment review:",
    comment,
  ].join("\n");
};

/**
 * The canonical decision, its approval comment and a plain-text summary, or
 * `undefined` on any doubt. Never throws.
 * @param {unknown} input `{ claim, generation, approval }`
 * @returns {{
 *   decision: { claim: Record<string, string>, generation: string,
 *     approval: import("./provider-inventory.mjs").PreviewProviderApproval },
 *   comment: string,
 *   summary: string,
 * } | undefined}
 */
export const previewApprovalProposal = (input) => {
  try {
    // Copy first: no getter or proxy runs twice, and later reads see one value.
    const copy = structuredClone(input);
    if (!isObject(copy) || !hasExactKeys(copy, decisionKeys)) return undefined;
    const { generation } = copy;
    if (typeof generation !== "string" || !decimalPattern.test(generation)) return undefined;
    const claim = readClaim(copy.claim);
    const row = exactApprovalRow(copy.approval);
    if (!claim || !row || !hasExactKeys(row, approvalKeys)) return undefined;
    const approval = ordered(row, approvalKeys);
    if (
      approval.repository_id !== claim.repository_id ||
      approval.pr_number !== claim.pr_number ||
      approval.head_sha !== claim.head_sha
    ) {
      return undefined;
    }
    const desired = desiredOf(claim, approval);
    if (
      !desired ||
      desired.environment_id !== claim.environment_id ||
      desired.resources.pr_number !== claim.pr_number ||
      desired.version.head_sha !== claim.head_sha ||
      desired.branch.head_ref !== approval.head_ref
    ) {
      return undefined;
    }
    const decision = { claim, generation, approval };
    const fields = fieldsOf(decision);
    if (!fields.every(([, value]) => typeof value === "string" && /^[!-~]+$/.test(value))) return undefined;
    const comment = commentOf(fields);
    return { decision: structuredClone(decision), comment, summary: summaryOf(decision, comment) };
  } catch {
    return undefined;
  }
};
