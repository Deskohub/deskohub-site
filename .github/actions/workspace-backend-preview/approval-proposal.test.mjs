import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  approvalCommentPattern,
  approvalProposalDomain,
  previewApprovalProposal,
} from "./approval-proposal.mjs";

// Synthetic decisions only; no value here names a real run or resource.
const repositoryId = "1015951989";
const sha = (char) => char.repeat(40);

const claimFor = (pr, overrides = {}) => ({
  repository_id: repositoryId,
  environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
  pr_number: String(pr),
  workflow_id: "424242",
  run_id: "9000000001",
  run_attempt: "1",
  workflow_sha: sha("b"),
  head_sha: sha("a"),
  ...overrides,
});

const approvalFor = (pr, overrides = {}) => ({
  repository_id: repositoryId,
  pr_number: String(pr),
  head_sha: sha("a"),
  head_ref: `feat/pr-${pr}`,
  vercel_deployment_id: `dpl_stub${pr}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${pr}`,
  ...overrides,
});

const decisionFor = (pr = 12, { claim = {}, approval = {}, generation = "1700000000000001" } = {}) => ({
  claim: claimFor(pr, claim),
  generation,
  approval: approvalFor(pr, approval),
});

const reversed = (value) => Object.fromEntries(Object.entries(value).reverse());

/** An independent recomputation of the digest the comment carries. */
const expectedComment = ({ claim, generation, approval }) => {
  const fields = [
    ["generation", generation],
    ...[
      "repository_id", "environment_id", "pr_number", "workflow_id",
      "run_id", "run_attempt", "workflow_sha", "head_sha",
    ].map((key) => [`claim.${key}`, claim[key]]),
    ...[
      "repository_id", "pr_number", "head_sha", "head_ref",
      "vercel_deployment_id", "neon_project_id", "neon_branch_id",
    ].map((key) => [`approval.${key}`, approval[key]]),
  ];
  const digest = createHash("sha256")
    .update(`${approvalProposalDomain}\n`)
    .update(JSON.stringify(fields))
    .digest("hex");
  return `workspace-preview-v1 sha256:${digest}`;
};

describe("previewApprovalProposal", () => {
  test("returns a fresh canonical decision, its comment and a summary of every field", () => {
    const input = decisionFor();
    const before = structuredClone(input);
    const proposal = previewApprovalProposal(input);
    assert.ok(proposal);
    assert.deepEqual(Object.keys(proposal), ["decision", "comment", "summary"]);
    assert.deepEqual(proposal.decision, before);
    assert.deepEqual(input, before);
    assert.notEqual(proposal.decision, input);
    assert.notEqual(proposal.decision.claim, input.claim);
    assert.notEqual(proposal.decision.approval, input.approval);
    assert.match(proposal.comment, approvalCommentPattern);
    assert.equal(proposal.comment, expectedComment(before));

    const values = [
      before.generation,
      ...Object.values(before.claim),
      ...Object.values(before.approval),
      `https://github.com/Deskohub/deskohub-site/actions/runs/${before.claim.run_id}/attempts/1`,
    ];
    for (const value of values) assert.ok(proposal.summary.includes(value), value);
    assert.equal(proposal.summary.split("\n").at(-1), proposal.comment);
    assert.match(proposal.summary, /Workflow SHA \(main\): +b{40}\n/);
    assert.match(proposal.summary, /Head SHA \(PR\): +a{40}\n/);
    assert.doesNotMatch(proposal.summary, /[<>`$]/);
  });

  test("is deterministic and ignores key order", () => {
    const input = decisionFor();
    const shuffled = {
      approval: reversed(input.approval),
      generation: input.generation,
      claim: reversed(input.claim),
    };
    const a = previewApprovalProposal(input);
    const b = previewApprovalProposal(shuffled);
    assert.deepEqual(b, a);
    assert.deepEqual(Object.keys(b.decision), ["claim", "generation", "approval"]);
    assert.deepEqual(Object.keys(b.decision.claim), Object.keys(input.claim));
    assert.deepEqual(Object.keys(b.decision.approval), Object.keys(input.approval));
  });

  test("changes the comment when any field changes to another valid decision", () => {
    const base = previewApprovalProposal(decisionFor()).comment;
    const alternatives = {
      generation: decisionFor(12, { generation: "1700000000000002" }),
      workflow_id: decisionFor(12, { claim: { workflow_id: "424243" } }),
      run_id: decisionFor(12, { claim: { run_id: "9000000002" } }),
      workflow_sha: decisionFor(12, { claim: { workflow_sha: sha("c") } }),
      head_sha: decisionFor(12, { claim: { head_sha: sha("d") }, approval: { head_sha: sha("d") } }),
      head_ref: decisionFor(12, { approval: { head_ref: "feat/other" } }),
      vercel_deployment_id: decisionFor(12, { approval: { vercel_deployment_id: "dpl_other" } }),
      neon_project_id: decisionFor(12, { approval: { neon_project_id: "other-project" } }),
      neon_branch_id: decisionFor(12, { approval: { neon_branch_id: "br-other" } }),
      // Swapping the two SHAs is a different decision, not the same one.
      swapped_shas: decisionFor(12, {
        claim: { workflow_sha: sha("a"), head_sha: sha("b") },
        approval: { head_sha: sha("b") },
      }),
    };
    const comments = new Set([base]);
    for (const [field, decision] of Object.entries(alternatives)) {
      const proposal = previewApprovalProposal(decision);
      assert.ok(proposal, field);
      assert.notEqual(proposal.comment, base, field);
      assert.equal(proposal.comment, expectedComment(decision), field);
      comments.add(proposal.comment);
    }
    assert.equal(comments.size, Object.keys(alternatives).length + 1);
  });

  test("refuses or changes the comment for a mutation of every single field", () => {
    const input = decisionFor();
    const base = previewApprovalProposal(input).comment;
    const mutate = (value) => (/^[0-9]+$/.test(value) ? `${value}1` : `${value.slice(0, -1)}${value.endsWith("e") ? "f" : "e"}`);
    const paths = [
      ["generation"],
      ...Object.keys(input.claim).map((key) => ["claim", key]),
      ...Object.keys(input.approval).map((key) => ["approval", key]),
    ];
    for (const path of paths) {
      const changed = structuredClone(input);
      const parent = path.length === 1 ? changed : changed[path[0]];
      const key = path.at(-1);
      parent[key] = mutate(parent[key]);
      const proposal = previewApprovalProposal(changed);
      assert.ok(proposal === undefined || proposal.comment !== base, path.join("."));
    }
  });

  test("a comment never replays between PRs or runs", () => {
    const pr12 = previewApprovalProposal(decisionFor(12));
    const pr13 = previewApprovalProposal(decisionFor(13, {
      approval: { vercel_deployment_id: "dpl_stub12", neon_branch_id: "br-stub-12", head_ref: "feat/pr-12" },
    }));
    const rerun = previewApprovalProposal(decisionFor(12, { claim: { run_id: "9000000002" } }));
    assert.ok(pr12 && pr13 && rerun);
    assert.notEqual(pr13.comment, pr12.comment);
    assert.notEqual(rerun.comment, pr12.comment);
    // A claim of one PR never pairs with an approval of another.
    assert.equal(previewApprovalProposal({ ...decisionFor(12), approval: approvalFor(13) }), undefined);
    assert.equal(previewApprovalProposal({ ...decisionFor(12), claim: claimFor(13) }), undefined);
  });

  test("refuses any doubt", () => {
    const valid = decisionFor();
    const withClaim = (claim) => ({ ...valid, claim: { ...valid.claim, ...claim } });
    const withApproval = (approval) => ({ ...valid, approval: { ...valid.approval, ...approval } });
    const { generation: _generation, ...missingGeneration } = valid;
    const { run_attempt: _attempt, ...claimWithoutAttempt } = valid.claim;
    const throwing = { ...valid, get approval() { throw new Error("boom"); } };
    const cases = {
      undefined: undefined,
      null: null,
      string: "workspace-preview-v1",
      array: [valid.claim, valid.generation, valid.approval],
      "extra key": { ...valid, extra: "x" },
      "missing key": missingGeneration,
      "claim extra key": withClaim({ note: "x" }),
      "claim missing key": { ...valid, claim: claimWithoutAttempt },
      "approval extra key": withApproval({ note: "x" }),
      "claim not object": { ...valid, claim: "x" },
      "approval array": { ...valid, approval: [valid.approval] },
      "numeric generation": { ...valid, generation: 1700000000000001 },
      "zero generation": { ...valid, generation: "0" },
      "padded generation": { ...valid, generation: " 1" },
      "too long generation": { ...valid, generation: "1".repeat(21) },
      "numeric pr": withClaim({ pr_number: 12 }),
      "numeric approval pr": withApproval({ pr_number: 12 }),
      "second attempt": withClaim({ run_attempt: "2" }),
      "zero run": withClaim({ run_id: "0" }),
      "foreign repository": withClaim({ repository_id: "1" }),
      "foreign approval repository": withApproval({ repository_id: "1" }),
      "wrong environment": withClaim({ environment_id: previewEnvironmentId({ repositoryId, prNumber: 13 }) }),
      "uppercase workflow sha": withClaim({ workflow_sha: sha("B") }),
      "short head sha": withClaim({ head_sha: "a".repeat(39) }),
      "workflow sha equals head sha": withClaim({ workflow_sha: sha("a") }),
      "approval head differs": withApproval({ head_sha: sha("c") }),
      "html head ref": withApproval({ head_ref: "<b>x</b>" }),
      "shell head ref": withApproval({ head_ref: "feat/$(id)" }),
      "spaced head ref": withApproval({ head_ref: "feat/a b" }),
      "newline head ref": withApproval({ head_ref: "feat/a\nApproved" }),
      "reserved head ref": withApproval({ head_ref: "main" }),
      "bad deployment": withApproval({ vercel_deployment_id: "dpl_<script>" }),
      "bad neon branch": withApproval({ neon_branch_id: "branch-1" }),
      "empty project": withApproval({ neon_project_id: "" }),
      "throwing getter": throwing,
      proxy: new Proxy(valid, {}),
      function: () => valid,
    };
    for (const [name, input] of Object.entries(cases)) {
      assert.equal(previewApprovalProposal(input), undefined, name);
    }
  });
});
