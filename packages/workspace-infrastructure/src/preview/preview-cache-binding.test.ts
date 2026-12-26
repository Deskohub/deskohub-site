import { expect, test } from "bun:test";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";

const { readPreviewRuntimeRecord } = await import(
  new URL("./preview-runtime-binding.mjs", import.meta.url).href
);
const readPreviewCacheBinding = async (
  input: Parameters<typeof readPreviewRuntimeRecord>[0]
) => {
  const bytes = await readPreviewRuntimeRecord(input);
  return bytes && decodePreviewEnvironmentBinding(bytes);
};
const { migrationFixture } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);
const { independentReopenings } = await import(
  new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
);

test("only the approved and freshly probed origin can receive a callback from each PR", async () => {
  const { start, mock, suite } = migrationFixture();
  const first = await start(1);
  const second = await start(2);
  const before = mock.writes.length;
  const origins: string[] = [];
  const results = await Promise.all(
    [first, second].map(async ({ run, options }, index) => {
      const record = await readPreviewRuntimeRecord({
        ...options,
        expected: { prNumber: 3 },
        deployment: {
          id: "dpl_Elsewhere",
          origin: "https://foreign.vercel.app",
        },
        sendFrontend: (url: string, init: RequestInit) => {
          origins[index] = new URL(url).origin;
          return options.sendFrontend(url, init);
        },
      });
      expect(record).toEqual(run.runtime.record);
      const result = decodePreviewEnvironmentBinding(record);
      if (!result) throw new Error("Missing controller handoff");
      return result;
    })
  );
  for (const [index, result] of results.entries()) {
    const row = suite.approvals[index];
    const origin = origins[index];
    if (!origin) throw new Error("Missing controller probe");
    expect(result).toEqual({
      deployment: { id: row.vercel_deployment_id, origin },
      expected: {
        prNumber: index + 1,
        headRef: row.head_ref,
        commitSha: row.head_sha,
        deploymentId: row.vercel_deployment_id,
        neonBranchId: row.neon_branch_id,
        databaseEndpoint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.expected)).toBe(true);
    expect(Object.isFrozen(result.deployment)).toBe(true);
    expect(previewProofIdentity(result.expected)).toBeDefined();
  }
  expect(origins[0]).not.toBe(origins[1]);
  expect(mock.writes).toHaveLength(before);

  const { options, pr, hooks, probes } = first;
  expect(
    await readPreviewCacheBinding({
      ...options,
      sendFrontend: second.options.sendFrontend,
    })
  ).toBeUndefined();
  hooks.probe = (proof: Response) => {
    pr.body = "## E2E flows\n- none\n";
    return proof;
  };
  expect(await readPreviewCacheBinding(options)).toBeUndefined();
  expect(await readPreviewCacheBinding(options)).toBeUndefined();
  expect(probes).toEqual(["GET", "GET"]);
  expect(mock.writes).toHaveLength(before);
}, 60000);

test("an updated destination depends on the intact publication after the probe", async () => {
  const ready = await independentReopenings("publishing");
  const stage = ready();
  const record = await readPreviewRuntimeRecord(stage.options);
  expect(record).toEqual(stage.runtime.record);
  const bound = decodePreviewEnvironmentBinding(record);
  if (!bound) throw new Error("Missing updated handoff");
  const { bindings, expected } = stage.sample.evidence.next;
  expect(bound.deployment.id).toBe(bindings.rollout.deployment_id);
  expect(bound.deployment.origin).toBe(expected.deploymentOrigin);
  expect(bound.expected.commitSha).toBe(stage.prior.desired.version.head_sha);
  stage.now.probe = (
    url: string,
    init: RequestInit,
    frontend: typeof stage
  ) => {
    stage.progress("publishing").live = undefined;
    return frontend.sendFrontend(url, init);
  };
  expect(await readPreviewCacheBinding(stage.options)).toBeUndefined();
  expect(stage.writes).toEqual([]);
  expect(stage.mutations).toEqual([]);
}, 120000);
