import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";
import { databaseFor } from "./preview-frontend.test-utils";

const { firstBuild, reviewedBuilds } = await import(
  new URL("./registry-deploy.test-utils.mjs", import.meta.url).href
);
const { createRequestedRegistry } = await import(
  new URL("./create-requested-registry.mjs", import.meta.url).href
);
const { createPreviewBuildController } = await previewAction(
  "preview-build-controller"
);
const { setup, sha } = await previewAction("provider-inventory.test-utils");

test("first claim requires an explicit idle record followed by its own Alchemy repository", async () => {
  const suite = setup();
  const runs = [firstBuild(suite, 1), firstBuild(suite, 2)];
  for (const { options, slot } of runs) {
    const controller = createPreviewBuildController(options);
    expect((await controller.claim()).state).toBe("refused");
    expect((await createRequestedRegistry(options)).state).toBe("refused");
    expect(slot.writes).toEqual([]);
  }
  await Promise.all(
    runs.map(async ({ options, slot, desired }) => {
      const controller = createPreviewBuildController(options);
      expect(await controller.initializeBuild()).toEqual({
        state: "initialized",
      });
      expect(slot.writes).toEqual([
        {
          schema: "workspace-preview-build/v1",
          repository_id: "1015951989",
          environment_id: desired.environment_id,
          pr_number: desired.resources.pr_number,
          workflow_id: options.workflowId,
          owner: null,
        },
      ]);
      expect((await controller.initializeBuild()).state).toBe("refused");
      expect((await controller.claim()).state).toBe("refused");
      expect((await createRequestedRegistry(options)).state).toBe(
        "repository-created"
      );
      const result = await controller.claim();
      expect(result.state).toBe("claimed");
      expect((await controller.beforeBuild(result.receipt)).state).toBe(
        "verified"
      );
      expect((await controller.initializeBuild()).state).toBe("refused");
      expect(slot.writes).toHaveLength(1);
    })
  );
  expect(suite.writes).toHaveLength(2);
}, 30_000);

for (const state of [
  "old",
  "deleted",
  "existing",
  "closed",
  "no demand",
  "wrong head",
  "approval",
  "lost lease",
  "project grant",
  "untrusted",
]) {
  test(`cannot initialize a build with ${state} evidence`, async () => {
    const suite = setup();
    const { options, slot, lease } = firstBuild(suite, 1);
    const pr = suite.world.prs.get(1);
    if (state === "old") slot.old.push("99");
    if (state === "deleted") slot.deleted.push("78");
    if (state === "existing") slot.live = true;
    if (state === "closed") pr.state = "closed";
    if (state === "no demand") pr.body = "## E2E flows\n- none\n";
    if (state === "wrong head") pr.head.sha = sha("f");
    if (state === "approval") suite.approvals.length = 0;
    if (state === "lost lease") lease.acquired = false;
    if (state === "project grant")
      suite.projectPolicy.bindings = [
        { role: "roles/cloudtasks.enqueuer", members: ["group:preview"] },
      ];
    if (state === "untrusted") options.env.GITHUB_REF_PROTECTED = "false";
    const controller = createPreviewBuildController(options);
    expect((await controller.initializeBuild()).state).toBe("refused");
    expect(slot.writes).toEqual([]);
    expect(suite.writes).toEqual([]);
  });
}

for (const fault of [
  "conflict",
  "ambiguous",
  "replaced",
  "not idle",
  "revoked",
]) {
  test(`do not confirm or repeat an uncertain idle record after ${fault}`, async () => {
    const suite = setup();
    const { options, slot, candidate } = firstBuild(
      suite,
      1,
      (event: string) => {
        if (event === "commit" && fault === "conflict") {
          slot.live = true;
          return new Response(null, { status: 412 });
        }
        if (event !== "committed") return;
        if (fault === "ambiguous") throw new Error("synthetic transport loss");
        if (fault === "replaced") candidate.entry.generation = "321";
        if (fault === "not idle") candidate.entry.record.owner = {};
        if (fault === "revoked") suite.approvals.length = 0;
      }
    );
    const controller = createPreviewBuildController(options);
    expect((await controller.initializeBuild()).state).toBe("refused");
    expect((await controller.initializeBuild()).state).toBe("refused");
    expect(slot.writes).toHaveLength(1);
    expect(suite.writes).toEqual([]);
  });
}

for (const fault of [
  "selection",
  "expired lease",
  "approval",
  "sandbox access",
  "registry residue",
]) {
  test(`recheck ${fault} before creating the first build record`, async () => {
    const suite = setup();
    let histories = 0;
    const { options, slot, row, lease } = firstBuild(
      suite,
      1,
      (event: string) => {
        if (event !== "history" || ++histories !== 2) return;
        if (fault === "selection")
          suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
        if (fault === "expired lease") lease.acquired = false;
        if (fault === "approval") suite.approvals.length = 0;
        if (fault === "sandbox access")
          suite.projectPolicy.bindings = [
            { role: "roles/cloudtasks.enqueuer", members: ["group:preview"] },
          ];
        if (fault === "registry residue")
          suite.registryState.putObject(row, {});
      }
    );
    expect(
      (await createPreviewBuildController(options).initializeBuild()).state
    ).toBe("refused");
    expect(histories).toBe(2);
    expect(slot.writes).toEqual([]);
  });
}

test("do not confirm a build generation that moves during the final inspection", async () => {
  const suite = setup();
  let reads = 0;
  const { options, candidate, slot } = firstBuild(suite, 1, (event: string) => {
    if (event === "readback" && ++reads === 2)
      candidate.entry.generation = "8333";
  });
  const result = await createPreviewBuildController(options).initializeBuild();
  expect(result).toEqual({
    state: "refused",
    reason: "initial-build-unconfirmed",
  });
  expect(reads).toBe(2);
  expect(slot.writes).toHaveLength(1);
});

test("two simultaneous requests can establish only one idle generation", async () => {
  const suite = setup();
  const { options, slot } = firstBuild(suite, 1);
  const results = await Promise.all([
    createPreviewBuildController(options).initializeBuild(),
    createPreviewBuildController(options).initializeBuild(),
  ]);
  expect(results.map((x) => x.state).sort()).toEqual([
    "initialized",
    "refused",
  ]);
  expect(slot.live).toBe(true);
  expect(suite.writes).toEqual([]);
});

test("a fresh review lets both same-head PRs publish images, configure their own queues and prove readiness", async () => {
  const { prepareDiscoveredApproval, recordPreparedApproval } =
    await previewAction("approval-controller");
  const suite = setup();
  const {
    runs: [first, second],
    record,
  } = reviewedBuilds(suite, [1, 2]);
  const { requestedPreview } = await import(
    new URL("./requested-preview.mjs", import.meta.url).href
  );
  const manual = suite.world.prs.get(1);
  manual.body = "## E2E flows\n- none\n";
  manual.labels = [{ name: "workspace-preview" }];
  first.options.requested = (await requestedPreview(first.options)).requested;
  expect(first.options.requested.run_e2e).toBe(false);
  expect(second.options.requested.run_e2e).toBe(true);
  expect((await prepareDiscoveredApproval(first.options)).state).toBe(
    "refused"
  );
  expect(record.versions).toHaveLength(0);
  expect(await first.setup()).toEqual({ state: "initialized" });
  expect(JSON.parse(record.live().bytes).approvals).toEqual([]);
  const [one, two] = await Promise.all([
    prepareDiscoveredApproval(first.options),
    prepareDiscoveredApproval(second.options),
  ]);
  expect(one.state).toBe("prepared");
  expect(two.state).toBe("prepared");
  expect((await recordPreparedApproval(first.reviewed(one))).state).toBe(
    "approved"
  );
  expect((await recordPreparedApproval(second.reviewed(two))).state).toBe(
    "refused"
  );
  expect(
    (await createPreviewBuildController(second.options).initializeBuild()).state
  ).toBe("refused");
  expect(second.slot.writes).toEqual([]);
  const again = await prepareDiscoveredApproval(second.options);
  expect(again.state).toBe("prepared");
  expect((await recordPreparedApproval(second.reviewed(again))).state).toBe(
    "approved"
  );
  const { approvals } = JSON.parse(record.live().bytes);
  expect(
    approvals.map((row: { pr_number: string }) => row.pr_number).sort()
  ).toEqual(["1", "2"]);
  expect(approvals[0].head_sha).toBe(approvals[1].head_sha);
  expect(approvals[0].vercel_deployment_id).not.toBe(
    approvals[1].vercel_deployment_id
  );
  expect(approvals[0].neon_branch_id).not.toBe(approvals[1].neon_branch_id);
  const { createLeaseReader } = await previewAction("coordinator-reader");
  const { readPreviewApprovals } = await previewAction("approval-record");
  const { publishPreviewBuild } = await previewAction("build-publication");
  const { inspectRequestedPreview } = await import(
    new URL("./inspect-requested-preview.mjs", import.meta.url).href
  );
  const { initialServiceSandbox } = await import(
    new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
  );
  const { createRequestedPublishingPreview } = await import(
    new URL("./create-requested-foundation.mjs", import.meta.url).href
  );
  const sandbox = initialServiceSandbox();
  await Promise.all(
    [first, second].map(async (run) => {
      const { options, candidate, desired } = run;
      const controller = createPreviewBuildController(options);
      expect((await controller.initializeBuild()).state).toBe("initialized");
      expect((await createRequestedRegistry(options)).state).toBe(
        "repository-created"
      );
      const result = await controller.claim();
      expect(result.state).toBe("claimed");
      expect((await controller.beforeBuild(result.receipt)).state).toBe(
        "verified"
      );
      // Run the publication checks and conditional release with a fake
      // artifact and push. Neither step gets access to the approval writer.
      const published = await publishPreviewBuild({
        ...options,
        receipt: result.receipt,
        readLease: createLeaseReader(options.connectCoordinator),
        readApprovals: () =>
          readPreviewApprovals({
            accessToken: options.approvalAccessToken,
            request: options.request,
          }),
        stageArtifact: async () => ({
          archive: "/synthetic/image.tar",
          archiveDigest: "a".repeat(64),
        }),
        pushImage: async (target: { desired: object }) => {
          expect(target.desired).toEqual(desired);
          return suite.publish(candidate);
        },
      });
      expect(published.state).toBe("published");
      expect(candidate.entry.record.owner).toBeNull();
      expect(await inspectRequestedPreview(options)).toEqual({
        state: "provision-required",
        action: "create",
      });
      const { options: approved, probes } = sandbox.forBuild(run);
      expect(await createRequestedPublishingPreview(approved)).toEqual({
        state: "publishing-configured",
        pr_number: Number(desired.resources.pr_number),
        head_sha: desired.version.head_sha,
      });
      expect(probes).toHaveLength(2);
      const database = {
        ...databaseFor(
          Number(desired.resources.pr_number),
          desired.environment_id
        ),
        version: "1",
      };
      const verified = await inspectRequestedPreview({ ...approved, database });
      expect(verified.state).toBe("observed");
      expect(verified.run_e2e).toBe(run === second);
      expect((await inspectRequestedPreview(approved)).state).toBe("refused");
    })
  );
  expect(record.versions).toHaveLength(3);
}, 30_000);
