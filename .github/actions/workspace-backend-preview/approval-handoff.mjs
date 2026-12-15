// Handoff of one reviewed Workspace preview approval decision between the
// protected main job that proposes it and the job that records it.
//
// `prepareApprovalHandoff(decision)` derives, from `previewApprovalProposal`:
// - `summary`: the proposal's plain-text summary, for the job summary;
// - `output`: one compact canonical JSON line `{"decision":…,"comment":…}`,
//   at most `maxApprovalHandoffLength` printable ASCII characters, for a job
//   output. It never carries the summary.
//
// `readApprovalHandoff(output, runId)` returns a fresh copy of the decision
// only when `output` is exactly the canonical line `prepareApprovalHandoff`
// gives for it, its comment is the decision's own digest comment, and the
// claim names `runId`. It fits `readDecision(runId)` of `recordPreviewApproval`.
//
// Neither function authorizes anything: authority comes from the exact
// environment review comment and the protected job boundary. Both are pure,
// never throw and never log; any doubt returns `undefined`.
import { previewApprovalProposal } from "./approval-proposal.mjs";
import { decimalPattern } from "./build-record.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";

export const maxApprovalHandoffLength = 4096;

const handoffKeys = ["decision", "comment"];
// Printable ASCII only: no newline, carriage return or other control character.
const lineOf = /^[ -~]+$/;

const outputOf = ({ decision, comment }) => JSON.stringify({ decision, comment });

const boundedLine = (value) =>
  typeof value === "string" && value.length <= maxApprovalHandoffLength && lineOf.test(value);

/**
 * The summary and the single-line job output of one decision, or `undefined`.
 * @param {unknown} decision `{ claim, generation, approval }`
 * @returns {{ summary: string, output: string } | undefined}
 */
export const prepareApprovalHandoff = (decision) => {
  try {
    const proposal = previewApprovalProposal(decision);
    if (!proposal) return undefined;
    const output = outputOf(proposal);
    return boundedLine(output) ? { summary: proposal.summary, output } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The exact decision of a canonical handoff of run `runId`, or `undefined`.
 * @param {unknown} output the job output `prepareApprovalHandoff` gave
 * @param {unknown} runId the current `GITHUB_RUN_ID`
 */
export const readApprovalHandoff = (output, runId) => {
  try {
    if (!boundedLine(output) || typeof runId !== "string" || !decimalPattern.test(runId)) return undefined;
    const parsed = JSON.parse(output);
    if (!isObject(parsed) || !hasExactKeys(parsed, handoffKeys)) return undefined;
    const proposal = previewApprovalProposal(parsed.decision);
    if (
      !proposal ||
      proposal.comment !== parsed.comment ||
      proposal.decision.claim.run_id !== runId ||
      // Byte-exact canonical form: no reordered, duplicate or escaped keys.
      outputOf(proposal) !== output
    ) {
      return undefined;
    }
    return proposal.decision;
  } catch {
    return undefined;
  }
};
