import { expect, test } from "bun:test";

const {
  firstPublicationWorld,
  publishFirstPreview,
  firstPreviewPair,
  firstCoverage,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { publishFixture } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const { planRequestedPreviewE2E, publishPreviewE2EStatus } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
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
    const run = await publishFixture(result, coverage);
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
  await publishFirstPreview(a, { until: "approve" });
  await publishFirstPreview(b, { after: "ledger", until: "approve" });
  const [first, second] = await Promise.all(
    [a, b].map((world) => publishFirstPreview(world, { after: "approve" }))
  );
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
