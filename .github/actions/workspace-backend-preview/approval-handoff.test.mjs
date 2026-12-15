import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  maxApprovalHandoffLength,
  prepareApprovalHandoff,
  readApprovalHandoff,
} from "./approval-handoff.mjs";
import { previewApprovalProposal } from "./approval-proposal.mjs";

// Synthetic decisions only; no value here names a real run or resource.
const repositoryId = "1015951989";
const runId = "9000000001";
const sha = (char) => char.repeat(40);

const decisionFor = ({ pr = 12, claim = {}, approval = {}, generation = "1700000000000001" } = {}) => ({
  claim: {
    repository_id: repositoryId,
    environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
    pr_number: String(pr),
    workflow_id: "424242",
    run_id: runId,
    run_attempt: "1",
    workflow_sha: sha("b"),
    head_sha: sha("a"),
    ...claim,
  },
  generation,
  approval: {
    repository_id: repositoryId,
    pr_number: String(pr),
    head_sha: sha("a"),
    head_ref: `feat/pr-${pr}`,
    vercel_deployment_id: `dpl_stub${pr}`,
    neon_project_id: "stub-project",
    neon_branch_id: `br-stub-${pr}`,
    ...approval,
  },
});

// Fixed so that a change to the canonical form or the digest is visible.
const fixedComment = "workspace-preview-v1 sha256:e28f0d7704a1c85c21be43bf1075928ffdba8a64e7bbf14de7ec6bc37f693a5c";

const outputFor = (decision) => prepareApprovalHandoff(decision).output;

// Any write to the console or the standard streams fails the test.
const quiet = { originals: [] };
beforeEach(() => {
  quiet.originals = [];
  const fail = () => assert.fail("approval handoff must not log");
  for (const [target, key] of [
    ...["log", "info", "warn", "error", "debug", "trace"].map((key) => [console, key]),
    [process.stdout, "write"],
    [process.stderr, "write"],
  ]) {
    quiet.originals.push([target, key, target[key]]);
    target[key] = fail;
  }
});
afterEach(() => {
  for (const [target, key, original] of quiet.originals) target[key] = original;
});

describe("prepareApprovalHandoff", () => {
  test("gives the proposal summary and one canonical line with the decision and fixed digest comment", () => {
    const input = decisionFor();
    const before = structuredClone(input);
    const handoff = prepareApprovalHandoff(input);
    const proposal = previewApprovalProposal(before);
    assert.ok(handoff && proposal);
    assert.deepEqual(Object.keys(handoff), ["summary", "output"]);
    assert.deepEqual(input, before);
    assert.equal(handoff.summary, proposal.summary);
    assert.equal(proposal.comment, fixedComment);
    assert.equal(handoff.output, JSON.stringify({ decision: before, comment: fixedComment }));
    assert.match(handoff.output, /^[ -~]+$/);
    assert.ok(handoff.output.length <= maxApprovalHandoffLength);
    assert.ok(!handoff.output.includes("Workspace preview approval proposal"));
  });

  test("is canonical regardless of input key order", () => {
    const input = decisionFor();
    const reversed = (value) => Object.fromEntries(Object.entries(value).reverse());
    const shuffled = {
      approval: reversed(input.approval),
      generation: input.generation,
      claim: reversed(input.claim),
    };
    assert.deepEqual(prepareApprovalHandoff(shuffled), prepareApprovalHandoff(input));
  });

  test("refuses any decision the proposal refuses", () => {
    const valid = decisionFor();
    const cases = [
      undefined,
      null,
      "decision",
      { ...valid, extra: "1" },
      { ...valid, generation: 1 },
      { ...valid, claim: { ...valid.claim, run_attempt: "2" } },
      { ...valid, approval: { ...valid.approval, head_ref: "feat/x\nrun=1" } },
      { ...valid, get approval() { throw new Error("boom"); } },
    ];
    for (const input of cases) assert.equal(prepareApprovalHandoff(input), undefined);
  });
});

describe("readApprovalHandoff", () => {
  test("returns a fresh copy of exactly the handed-off decision for the same run", () => {
    const input = decisionFor();
    const output = outputFor(input);
    const first = readApprovalHandoff(output, runId);
    const second = readApprovalHandoff(output, runId);
    assert.deepEqual(first, input);
    assert.notEqual(first, second);
    assert.equal(previewApprovalProposal(first).comment, fixedComment);
  });

  test("refuses a handoff of another run", () => {
    const output = outputFor(decisionFor());
    const otherRun = outputFor(decisionFor({ claim: { run_id: "9000000002" } }));
    assert.equal(readApprovalHandoff(output, "9000000002"), undefined);
    assert.equal(readApprovalHandoff(otherRun, runId), undefined);
    for (const id of [undefined, 9000000001, "", "09000000001", " 9000000001", "9000000001\n"]) {
      assert.equal(readApprovalHandoff(output, id), undefined, String(id));
    }
  });

  test("refuses a tampered decision or comment", () => {
    const decision = decisionFor();
    const tampered = [
      { decision: { ...decision, generation: "1700000000000002" }, comment: fixedComment },
      {
        decision: { ...decision, approval: { ...decision.approval, vercel_deployment_id: "dpl_other" } },
        comment: fixedComment,
      },
      { decision, comment: fixedComment.replace(/c$/, "d") },
      { decision, comment: fixedComment.toUpperCase() },
      // A valid decision of another PR with this decision's comment.
      { decision: decisionFor({ pr: 13 }), comment: fixedComment },
    ];
    for (const value of tampered) assert.equal(readApprovalHandoff(JSON.stringify(value), runId), undefined);
  });

  test("refuses malformed, extra, ambiguous or non-canonical output", () => {
    const decision = decisionFor();
    const output = outputFor(decision);
    const reversed = (value) => Object.fromEntries(Object.entries(value).reverse());
    const cases = {
      undefined: undefined,
      number: 1,
      object: { decision, comment: fixedComment },
      empty: "",
      truncated: output.slice(0, -1),
      notJson: `x${output}`,
      array: JSON.stringify([decision, fixedComment]),
      nullValue: "null",
      missingComment: JSON.stringify({ decision }),
      extraKey: JSON.stringify({ decision, comment: fixedComment, summary: "s" }),
      extraDecisionKey: JSON.stringify({ decision: { ...decision, extra: "1" }, comment: fixedComment }),
      duplicateKey: output.replace('{"decision":', `{"comment":"${fixedComment}","decision":`),
      reorderedTop: JSON.stringify({ comment: fixedComment, decision }),
      reorderedClaim: JSON.stringify({ decision: { ...decision, claim: reversed(decision.claim) }, comment: fixedComment }),
      whitespace: JSON.stringify({ decision, comment: fixedComment }, null, 1),
      leadingSpace: ` ${output}`,
      trailingNewline: `${output}\n`,
      escaped: output.replace('"generation"', '"gener\\u0061tion"'),
      overlong: output + " ".repeat(maxApprovalHandoffLength),
      nonAscii: output.replace("feat/pr-12", "feat/pr-1é"),
    };
    for (const [name, value] of Object.entries(cases)) {
      assert.equal(readApprovalHandoff(value, runId), undefined, name);
    }
  });

  test("never throws on hostile input", () => {
    const hostile = { toString() { throw new Error("boom"); } };
    assert.equal(readApprovalHandoff(hostile, runId), undefined);
    assert.equal(readApprovalHandoff(outputFor(decisionFor()), hostile), undefined);
  });
});
