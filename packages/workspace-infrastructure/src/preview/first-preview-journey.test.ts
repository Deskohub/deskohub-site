import { expect, test } from "bun:test";

const {
  firstPublicationWorld,
  publishFirstPreview,
  firstPreviewPair,
  publishPreviewPair,
  firstCoverage,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { dispatchFixture } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);
const { publishFixture } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const {
  planRequestedPreviewE2E,
  dispatchRequestedPreviewE2E,
  publishPreviewE2EStatus,
} = await import(new URL("./plan-preview-e2e.mjs", import.meta.url).href);
const { migrationRequest } = await import(
  new URL("./migrate-requested-preview.test-utils.mjs", import.meta.url).href
);
const { migrateRequestedPreview, inspectRequestedMigration } = await import(
  new URL("./migrate-requested-preview.mjs", import.meta.url).href
);
const { verifyPreviewMigration } = await import(
  new URL("./verify-preview-migration.mjs", import.meta.url).href
);

for (const [flows, result, kind] of [
  ["admin", "success", "passed"],
  ["none", "label", "skipped-none"],
] as const) {
  test("carry the requested frontend through the verified " +
    flows +
    " verdict", async () => {
    const world = firstPublicationWorld(1, { flows });
    const { observed } = await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    expect(coverage.target.generation).toBe(observed.generation);
    expect(coverage.target.deployment_id).toBe(world.state.requested);
    expect(coverage.target.head_sha).toBe(world.pr.head.sha);
    const migration = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    const migrated = await migrateRequestedPreview(migration.options);
    expect(migrated).toEqual({
      state: "migrated",
      pr_number: 1,
      head_sha: observed.head_sha,
      generation: observed.generation,
    });
    expect(migration.applied).toHaveLength(1);
    expect(migration.entry("confirmed").vercel_deployment_id).toBe(
      world.state.requested
    );
    expect(await inspectRequestedMigration(migration.options)).toEqual({
      ...migrated,
      state: "confirmed",
    });
    const before = world.sandbox.writes.length;
    const run = await publishFixture(
      result,
      { ...coverage, migrated: migration },
      world.journal
    );
    expect(run.migrated).toBe(migration);
    expect(migration.applied).toHaveLength(1);
    expect(await publishPreviewE2EStatus(run.writer)).toEqual({
      state: "published",
      kind,
      flows,
    });
    expect(run.posts).toHaveLength(result === "label" ? 0 : 1);
    expect(run.starts.uploads()).toHaveLength(run.posts.length);
    expect(run.journal.uploads()).toHaveLength(run.posts.length);
    if (result !== "label") {
      expect(run.posts[0].inputs.preview_deployment).toBe(
        world.state.requested
      );
      expect(run.posts[0].inputs.preview_generation).toBe(observed.generation);
      expect(run.posts[0].inputs.flows).toBe(flows);
    }
    expect(run.status.posts).toHaveLength(1);
    expect(world.transport.posts).toHaveLength(1);
    expect(world.sandbox.writes).toHaveLength(before);
  }, 60000);
}

test("two same-head requests share the approval ledger but no deployment, writer, or commit verdict", async () => {
  const [a, b] = firstPreviewPair();
  expect(a.world).toBe(b.world);
  expect(a.sandbox).toBe(b.sandbox);
  expect(a.ledger).toBe(b.ledger);
  expect(a.journal).toBe(b.journal);
  expect(a.world.branches.size).toBe(0);
  expect(a.world.deployments.size).toBe(0);
  expect(a.ledger.versions).toHaveLength(0);
  expect(a.pr.head.sha).toBe(b.pr.head.sha);
  expect(a.pr.head.ref).not.toBe(b.pr.head.ref);
  const {
    published: [first, second],
  } = await publishPreviewPair([a, b]);
  expect(first.observed.generation).not.toBe(second.observed.generation);
  expect(first.deploymentId).not.toBe(second.deploymentId);
  expect(a.approvals().approvals).toHaveLength(2);
  expect(a.world.branches.size).toBe(2);
  const [left, right] = await Promise.all([firstCoverage(a), firstCoverage(b)]);
  const before = a.sandbox.writes.length;
  for (const [own, other] of [
    [left, right],
    [right, left],
  ]) {
    expect(own.owners).toHaveLength(2);
    expect(await planRequestedPreviewE2E(own.input)).toMatchObject({
      reason: "shared-head",
    });
    expect((await verifyPreviewMigration(own.sample.options)).state).toBe(
      "verified"
    );
    expect(
      (
        await verifyPreviewMigration({
          ...own.sample.options,
          pooled: other.sample.options.pooled,
        })
      ).state
    ).toBe("unknown");
    expect(own.history.records).toHaveLength(0);
  }
  expect(a.sandbox.writes).toHaveLength(before);
}, 60000);

const { approvalRecordBytes } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-record.mjs",
    import.meta.url
  ).href
);
const { activeRun } = await import(
  new URL("./verify-preview-e2e-run.test-utils.mjs", import.meta.url).href
);
const { verifyPreviewE2ERun } = await import(
  new URL("./verify-preview-e2e-run.mjs", import.meta.url).href
);

async function sharedLedgerCoverage() {
  const world = firstPublicationWorld(1);
  await publishFirstPreview(world);
  const [mine] = world.approvals().approvals;
  const other = {
    ...mine,
    pr_number: "2",
    head_ref: "feat/pr-2",
    head_sha: "b".repeat(40),
    vercel_deployment_id: "dpl_2xbbbbbb",
    neon_branch_id: "br-pr-2",
  };
  const replace = (rows: unknown[]) =>
    world.ledger.put(approvalRecordBytes(rows));
  const unrelated = () => replace([mine, other]);
  const lapse = () => {
    replace([other]);
    replace([mine, other]);
  };
  const coverage = await firstCoverage(world);
  return { coverage, unrelated, lapse };
}

test("a sibling approval cannot invalidate the active E2E run but a removed and re-added approval does", async () => {
  const { coverage, unrelated, lapse } = await sharedLedgerCoverage();
  const run = await activeRun(coverage);
  expect(await verifyPreviewE2ERun(run.verify)).toEqual(run.expected());
  unrelated();
  expect(await verifyPreviewE2ERun(run.verify)).toEqual(run.expected());
  lapse();
  expect(await verifyPreviewE2ERun(run.verify)).toEqual({
    state: "unknown",
    reason: "run-unverified",
  });
}, 60000);

for (const continuous of [true, false]) {
  test("verify the recorded approval up to the status write after " +
    (continuous ? "another PR update" : "an approval lapse"), async () => {
    const { coverage, unrelated, lapse } = await sharedLedgerCoverage();
    const run = await publishFixture("success", coverage);
    if (continuous) unrelated();
    else lapse();
    const answer = await publishPreviewE2EStatus(run.writer);
    if (continuous)
      expect(answer).toEqual({
        state: "published",
        kind: "passed",
        flows: "admin",
      });
    else expect(answer.state).toBe("unknown");
    expect(run.status.posts).toHaveLength(continuous ? 1 : 0);
  }, 60000);
}

// Exercise the last decision before each mutation. Returning true approves
// that operation only. It cannot replace the independent live PR approval.
for (const stage of ["intent", "writer", "confirmation"] as const) {
  for (const change of ["approval withdrawal", "schema change"] as const) {
    test(`${change} at the final migration ${stage} decision stops that write`, async () => {
      const world = firstPublicationWorld(1);
      await publishFirstPreview(world);
      const coverage = await firstCoverage(world);
      const migration = migrationRequest(
        coverage.sample.options,
        world.desired,
        world.journal
      );
      const { hooks, applied, uploads, options } = migration;
      let atWriter = false;
      hooks.atWriter = () => {
        atWriter = true;
      };
      let decisions = 0;
      // Journal writes check both before and inside the storage adapter.
      const last = stage === "writer" ? 2 : 4;
      hooks.decision = () => {
        const pending = {
          intent: uploads.length === 0,
          writer: atWriter && applied.length === 0,
          confirmation: applied.length > 0,
        };
        if (pending[stage] && ++decisions === last) {
          if (change === "approval withdrawal")
            world.ledger.put(approvalRecordBytes([]));
          else migration.writer.schema = "e".repeat(64);
        }
        return true;
      };
      expect(await migrateRequestedPreview(options)).toEqual({
        state: "unknown",
        reason: "migration-unverified",
      });
      if (change === "approval withdrawal")
        expect(world.approvals().approvals).toEqual([]);
      else expect(migration.writer.schema).toBe("e".repeat(64));
      expect(decisions).toBe(last);
      expect(applied).toHaveLength(stage === "confirmation" ? 1 : 0);
      expect(uploads).toEqual(stage === "intent" ? [] : ["intent"]);
    }, 60000);
  }
}

test("approval withdrawal at the final dispatch decision leaves only an intent", async () => {
  const world = firstPublicationWorld(1, { flows: "admin" });
  await publishFirstPreview(world);
  const { journal, options, posts, dispatchHooks, starts } =
    await dispatchFixture(await firstCoverage(world), world.journal);
  let decisions = 0;
  dispatchHooks.approve = () => {
    if (
      journal.uploads().length === 1 &&
      posts.length === 0 &&
      ++decisions === 3
    ) {
      world.ledger.put(approvalRecordBytes([]));
    }
    return true;
  };
  expect(await dispatchRequestedPreviewE2E(options)).toEqual({
    state: "unknown",
    reason: "dispatch-unverified",
  });
  expect(world.approvals().approvals).toEqual([]);
  expect(journal.uploads()).toHaveLength(1);
  expect(posts).toHaveLength(0);
  expect(starts.uploads()).toHaveLength(0);
}, 60000);

test("approval withdrawal at the final status decision leaves only an intent", async () => {
  const world = firstPublicationWorld(1, { flows: "none" });
  await publishFirstPreview(world);
  const { status, writer, decisionsForStatus } = await publishFixture(
    "label",
    await firstCoverage(world),
    world.journal
  );
  let decisions = 0;
  decisionsForStatus.allow = () => {
    if (
      status.intents().length === 1 &&
      status.posts.length === 0 &&
      ++decisions === 4
    ) {
      world.ledger.put(approvalRecordBytes([]));
    }
    return true;
  };
  expect(await publishPreviewE2EStatus(writer)).toEqual({
    state: "unknown",
    reason: "status-unverified",
  });
  expect(world.approvals().approvals).toEqual([]);
  expect(status.intents()).toHaveLength(1);
  expect(status.posts).toHaveLength(0);
  expect(status.receipts()).toHaveLength(0);
}, 60000);

test("the final dispatch decision must keep the original live generation even when this PR is unchanged", async () => {
  const { coverage, unrelated } = await sharedLedgerCoverage();
  const { options, dispatchHooks, posts, journal } =
    await dispatchFixture(coverage);
  let decisions = 0;
  dispatchHooks.approve = () => {
    if (!journal.uploads().length && ++decisions === 2) unrelated();
    return true;
  };
  expect(await dispatchRequestedPreviewE2E(options)).toEqual({
    state: "unknown",
    reason: "dispatch-unverified",
  });
  expect(decisions).toBe(2);
  expect(journal.uploads()).toHaveLength(0);
  expect(posts).toHaveLength(0);
}, 60000);
