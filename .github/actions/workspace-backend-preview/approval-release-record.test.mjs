import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import {
  approvalReleaseKey,
  canonicalApprovalRelease,
  decodeApprovalRelease,
  parseApprovalReleaseKey,
} from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentPlanKey } from "./deployment-retirement-record.mjs";
import { environmentFor, releaseFor } from "./approval-release.test-utils.mjs";
import { digest, encode, sha } from "./drain-receipt.test-utils.mjs";
import { drainReceiptKey } from "./drain-record.mjs";
import { repositoryId } from "./target.mjs";

const environmentId = environmentFor("42");
const scope = { repositoryId: String(repositoryId), prNumber: "42", environmentId, headSha: sha("a") };
const release = releaseFor();

describe("approval release key", () => {
  test("names one release per environment, outside every other record", () => {
    const key = approvalReleaseKey(environmentId);
    assert.equal(key, `preview-approval-releases/v1/${environmentId}.json`);
    for (const other of [approvalRecordKey, buildRecordKey(environmentId), drainReceiptKey(environmentId),
      deploymentPlanKey(environmentId)]) {
      assert.notEqual(key, other);
      assert.ok(!other.startsWith(key) && !key.startsWith(other));
    }
    const sibling = approvalReleaseKey(environmentFor("4"));
    assert.ok(!key.startsWith(sibling) && !sibling.startsWith(key));
    assert.deepEqual(parseApprovalReleaseKey(key), { environmentId });
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, { toString: () => environmentId }]) {
      assert.throws(() => approvalReleaseKey(value), TypeError);
    }
    for (const value of [undefined, `${key}.bak`, `preview-approval-releases/v1/${environmentId}/x.json`,
      `preview-approval-releases/v0/${environmentId}.json`, buildRecordKey(environmentId), approvalRecordKey]) {
      assert.equal(parseApprovalReleaseKey(value), undefined);
    }
  });
});

describe("canonicalApprovalRelease", () => {
  test("accepts exactly the canonical, scope-bound release and copies it", () => {
    const copy = canonicalApprovalRelease(release, scope);
    assert.deepEqual(copy, release);
    assert.notEqual(copy, release);
    assert.deepEqual(Object.keys(copy), [
      "schema", "repository_id", "pr_number", "environment_id", "head_sha", "head_ref", "vercel_deployment_id",
      "neon_project_id", "neon_branch_id", "approval_generation", "build_generation", "cloud_generation",
      "plan_generation", "cleanup_digest", "workflow_id", "run_id", "run_attempt", "controller_sha", "closed_at",
      "observed_at",
    ]);
    // The storage boundary binds no head; the journal always does.
    assert.deepEqual(canonicalApprovalRelease(releaseFor("42", { head_sha: sha("b") }), { ...scope, headSha: undefined }),
      releaseFor("42", { head_sha: sha("b") }));
    // observed_at may equal the whole-second close.
    assert.ok(canonicalApprovalRelease(releaseFor("42", { observed_at: "2026-12-16T10:11:12.000Z" }), scope));
  });

  test("refuses every unbound, reserved, malformed or extra value", () => {
    const getter = { ...release };
    Object.defineProperty(getter, "run_id", { enumerable: true, get: () => "9001" });
    const cases = [
      ...[
        ["schema", "workspace-preview-approvals/v1"], ["repository_id", "1"], ["repository_id", repositoryId],
        ["pr_number", "43"], ["pr_number", 42], ["environment_id", environmentFor("43")],
        ["environment_id", "wp-000000-42"], ["head_sha", sha("b")], ["head_sha", sha("A")],
        ["head_ref", "main"], ["head_ref", "HEAD"], ["head_ref", "e2e/nightly"], ["head_ref", "refs/heads/feat"],
        ["head_ref", "feat..x"], ["head_ref", "feat.lock"], ["vercel_deployment_id", "prj_stub"],
        ["vercel_deployment_id", "https://x.vercel.app"], ["neon_project_id", "Stub"], ["neon_branch_id", "main"],
        ["approval_generation", "0"], ["approval_generation", "01"], ["approval_generation", 1680000000000001],
        ["build_generation", "-1"], ["cloud_generation", ""], ["plan_generation", "1.5"],
        ["cleanup_digest", digest("A")], ["cleanup_digest", `sha256:${digest("1")}`], ["cleanup_digest", digest("1").slice(1)],
        ["workflow_id", "0"], ["run_id", "x"], ["run_attempt", "2"], ["controller_sha", "main"],
        ["closed_at", "2026-12-16T10:11:12.000Z"], ["closed_at", "2026-12-16T10:11:13Z"], ["closed_at", "yesterday"],
        ["observed_at", "2026-12-16T10:11:12Z"], ["observed_at", "2026-12-16T10:11:12.3Z"],
        ["observed_at", "2026-12-16T10:11:11.999Z"], ["observed_at", { toString: () => release.observed_at }],
      ].map(([field, value]) => releaseFor("42", { [field]: value })),
      Object.fromEntries(Object.entries(release).reverse()),
      Object.fromEntries(Object.entries(release).filter(([field]) => field !== "plan_generation")),
      { ...release, url: "https://x.vercel.app" },
      { ...release, customer_email: "x@example.com" },
      Object.assign(Object.create(null), release),
      getter,
      releaseFor("43"),
      JSON.stringify(release),
      null,
    ];
    for (const entry of cases) assert.equal(canonicalApprovalRelease(entry, scope), undefined, JSON.stringify(entry));
  });

  test("decodes only exactly the canonical bytes within the bound", () => {
    const bytes = encode(release);
    assert.deepEqual(decodeApprovalRelease(bytes, scope), release);
    for (const other of [
      encode(release, 1),
      new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]),
      new TextEncoder().encode(`${new TextDecoder().decode(bytes)}\n`),
      encode({ ...release, observed_at: "x".repeat(5 * 1024) }),
      encode(releaseFor("42", { head_sha: sha("b") })),
      new Uint8Array(),
      new TextDecoder().decode(bytes),
    ]) {
      assert.equal(decodeApprovalRelease(other, scope), undefined);
    }
  });
});
