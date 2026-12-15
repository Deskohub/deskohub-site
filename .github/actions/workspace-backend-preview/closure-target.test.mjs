import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { resolveClosureTarget } from "./closure-target.mjs";

// Synthetic approval records only; nothing here reaches a bucket or provider.
const repositoryId = "1015951989";
const project = "stub-project";
const sha = (char) => char.repeat(40);

const approval = (pr, overrides = {}) => ({
  repository_id: repositoryId,
  pr_number: String(pr),
  head_sha: sha("a"),
  head_ref: `feat/pr-${pr}`,
  vercel_deployment_id: `dpl_stub${pr}`,
  neon_project_id: project,
  neon_branch_id: `br-stub-${pr}`,
  ...overrides,
});

const recordOf = (approvals, overrides = {}) => ({ generation: "1700000000000001", approvals, ...overrides });

const resolve = (record, overrides = {}) =>
  resolveClosureTarget({ record, prNumber: "12", headSha: sha("a"), neonProjectId: project, ...overrides });

const expected = (pr, headSha, headRef) =>
  desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: String(pr), head_sha: headSha, head_ref: headRef });

describe("resolveClosureTarget", () => {
  test("derives the canonical target of the one matching approval", () => {
    const record = recordOf([approval(12)]);
    const before = structuredClone(record);
    const desired = resolve(record);
    assert.deepEqual(desired, expected(12, sha("a"), "feat/pr-12"));
    assert.deepEqual(record, before);
  });

  test("returns a fresh copy on every call", () => {
    const record = recordOf([approval(12)]);
    const first = resolve(record);
    const second = resolve(record);
    assert.notEqual(first, second);
    first.branch.head_ref = "tampered";
    assert.deepEqual(second, expected(12, sha("a"), "feat/pr-12"));
  });

  test("resolves each of simultaneous PRs only to its own approval", () => {
    const record = recordOf([
      approval(12),
      approval(13, { head_sha: sha("b") }),
      approval(14, { head_sha: sha("c"), neon_project_id: "other-project" }),
    ]);
    assert.deepEqual(resolve(record), expected(12, sha("a"), "feat/pr-12"));
    assert.deepEqual(resolve(record, { prNumber: "13", headSha: sha("b") }), expected(13, sha("b"), "feat/pr-13"));
    // Another PR's head or project never resolves this PR.
    assert.equal(resolve(record, { headSha: sha("b") }), undefined);
    assert.equal(resolve(record, { prNumber: "13" }), undefined);
    assert.equal(resolve(record, { prNumber: "14", headSha: sha("c") }), undefined);
    assert.deepEqual(
      resolve(record, { prNumber: "14", headSha: sha("c"), neonProjectId: "other-project" }),
      expected(14, sha("c"), "feat/pr-14")
    );
  });

  test("returns undefined without an approval of the PR", () => {
    assert.equal(resolve(recordOf([])), undefined);
    assert.equal(resolve(recordOf([approval(13)])), undefined);
  });

  test("returns undefined for another head or Neon project", () => {
    assert.equal(resolve(recordOf([approval(12)]), { headSha: sha("b") }), undefined);
    assert.equal(resolve(recordOf([approval(12, { neon_project_id: "other-project" })])), undefined);
  });

  test("rejects the whole record when any row is ambiguous or invalid", () => {
    const rows = [
      [approval(12), approval(12, { vercel_deployment_id: "dpl_other", neon_branch_id: "br-other" })],
      [approval(12), approval(13, { vercel_deployment_id: "dpl_stub12" })],
      [approval(12), approval(13, { neon_branch_id: "br-stub-12" })],
      [approval(12), approval(13, { head_ref: "feat/pr-12" })],
      [approval(12), approval(13, { head_sha: "not-a-sha" })],
      [approval(12), approval(13, { repository_id: "1" })],
      [approval(12), { ...approval(13), extra: "x" }],
      [approval(12), approval(13, { pr_number: 13 })],
      [approval(12), null],
    ];
    for (const approvals of rows) assert.equal(resolve(recordOf(approvals)), undefined);
  });

  test("rejects a record that is not exactly what the reader returns", () => {
    const valid = [approval(12)];
    for (const record of [
      undefined,
      null,
      valid,
      { approvals: valid },
      recordOf(valid, { generation: 1700000000000001 }),
      recordOf(valid, { generation: "0" }),
      recordOf(valid, { generation: "" }),
      recordOf(valid, { schema: "workspace-preview-approvals/v1" }),
      recordOf({ 0: approval(12), length: 1 }),
    ]) {
      assert.equal(resolve(record), undefined);
    }
  });

  test("pins the PR, SHA and project as exact strings", () => {
    const record = recordOf([approval(12)]);
    for (const overrides of [
      { prNumber: 12 },
      { prNumber: "012" },
      { prNumber: " 12" },
      { headSha: sha("A") },
      { headSha: sha("a").slice(1) },
      { neonProjectId: "Stub-Project" },
      { neonProjectId: undefined },
    ]) {
      assert.equal(resolve(record, overrides), undefined);
    }
    assert.equal(resolveClosureTarget(), undefined);
  });

  test("rejects a head ref that is not canonical", () => {
    assert.equal(resolve(recordOf([approval(12, { head_ref: "refs/heads/feat" })])), undefined);
    assert.equal(resolve(recordOf([approval(12, { head_ref: "" })])), undefined);
  });
});
