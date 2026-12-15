import { expect, test } from "bun:test";
import {
  previewBackendBranchTag,
  previewRuntimeGeneration,
} from "./preview-generation";
import { previewProofIdentity } from "./preview-proof-target";

const target = {
  prNumber: 1878,
  headRef: "feat/preview",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_mock",
  neonBranchId: "br-synthetic",
  databaseEndpoint: "b".repeat(64),
};

test("a PR proof binds every approved identity independently of the pilot", () => {
  const identity = previewProofIdentity(target);
  expect(identity?.generation).toMatch(/^[a-f0-9]{64}$/);
  expect(identity?.desired.resources.repository_id).toBe("1015951989");
  expect(identity?.workerOrigin).toBe(
    `https://c-aaaaaaaaaaaaaaaa---${identity?.desired.environment_id}-tasks-759037106024.europe-west1.run.app`
  );
  expect(previewProofIdentity({ ...target })).toEqual(identity);
  const generations = new Set([
    identity?.generation,
    previewRuntimeGeneration({
      ...target,
      branchTag: previewBackendBranchTag(target.headRef),
    }),
  ]);
  for (const change of [
    { prNumber: 1879 },
    { headRef: "feat/other" },
    { commitSha: `${"a".repeat(39)}b` },
    { deploymentId: "dpl_other" },
    { neonBranchId: "br-replacement" },
    { databaseEndpoint: "c".repeat(64) },
  ]) {
    const other = previewProofIdentity({ ...target, ...change });
    expect(other).toBeDefined();
    expect(generations.has(other?.generation)).toBe(false);
    generations.add(other?.generation);
  }
  expect(
    previewProofIdentity({ ...target, prNumber: 999999999 })
  ).toBeDefined();
});

test("rejects malformed or reserved identities before deriving a proof", () => {
  for (const change of [
    ...[0, -1, 0.1, NaN, Infinity, 1e9].map((prNumber) => ({ prNumber })),
    ...[
      "main",
      "e2e/nightly",
      "HEAD",
      "ORIG_HEAD",
      "refs/heads/pr",
      "a/b.lock",
      "a//b",
      "a..b",
      "a/.b",
      "a.",
      "a/",
      "a".repeat(201),
    ].map((headRef) => ({ headRef })),
    { commitSha: "A".repeat(40) },
    { deploymentId: "preview" },
    { neonBranchId: "br-" },
    { databaseEndpoint: "b".repeat(63) },
  ]) {
    expect(previewProofIdentity({ ...target, ...change })).toBeUndefined();
  }
});
