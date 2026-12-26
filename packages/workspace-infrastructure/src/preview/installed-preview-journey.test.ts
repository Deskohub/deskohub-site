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
const { publishFixture } = await import(
  new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
);
const {
  planRequestedPreviewE2E,
  publishPreviewE2EStatus,
  dispatchRequestedPreviewE2E,
} = await import(new URL("./plan-preview-e2e.mjs", import.meta.url).href);
const { migrationRequest } = await import(
  new URL("./migrate-requested-preview.test-utils.mjs", import.meta.url).href
);
const { migrateRequestedPreview } = await import(
  new URL("./migrate-requested-preview.mjs", import.meta.url).href
);
const { verifyPreviewMigration } = await import(
  new URL("./verify-preview-migration.mjs", import.meta.url).href
);
const { dispatchFixture } = await import(
  new URL("./dispatch-preview-e2e.test-utils.mjs", import.meta.url).href
);

const timeout = 240000;
const unknown = { state: "unknown", reason: "migration-unverified" };
const writers = ["recordAccess", "authorizeRecord", "acceptRuntimeBinding"];

type Call = { role: string; method: string; host: string; path: string };

test(
  "a first installed preview carries its pinned record from an empty ledger through migration, E2E and status",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    expect(world.ledger.versions).toHaveLength(0);
    const { observed } = await publishFirstPreview(world);
    const { provisioned } = world.publication;
    const { record } = provisioned;
    // The install itself wrote the record through every provider role.
    const roles = new Set(record.calls.map((c: Call) => c.role));
    for (const role of ["state", "container", "grant", "version", "journal"])
      expect(roles).toContain(role);
    expect(record.rejected).toBeEmpty();
    expect(record.version()?.name).toBe(record.identity.version);
    expect(provisioned.decisions.length).toBeGreaterThan(0);
    for (const field of writers)
      expect(provisioned.options).not.toHaveProperty(field);
    expect(provisioned.options.bindingJournalToken).toBe(record.viewerToken);
    expect(record.viewerToken).not.toBe(record.credentials.bindingJournalToken);
    expect(record.deploymentId).toBe(world.deploymentId);
    expect(world.state.requested).toBe(world.deploymentId);

    const installed = record.calls.length;
    const coverage = await firstCoverage(world);
    expect(coverage.target).toMatchObject({
      generation: observed.generation,
      deployment_id: world.deploymentId,
      head_sha: world.pr.head.sha,
    });
    const migration = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    expect(await migrateRequestedPreview(migration.options)).toEqual({
      state: "migrated",
      pr_number: 1,
      head_sha: observed.head_sha,
      generation: observed.generation,
    });
    expect(migration.applied).toHaveLength(1);
    const before = world.sandbox.writes.length;
    const run = await publishFixture(
      "success",
      { ...coverage, migrated: migration },
      world.journal
    );
    expect(await publishPreviewE2EStatus(run.writer)).toEqual({
      state: "published",
      kind: "passed",
      flows: "admin",
    });
    expect(run.posts).toHaveLength(1);
    expect(run.posts[0].inputs.preview_deployment).toBe(world.deploymentId);
    expect(run.posts[0].inputs.preview_generation).toBe(observed.generation);
    expect(run.status.posts).toHaveLength(1);
    expect(world.sandbox.writes).toHaveLength(before);
    // After the install no stage holds a writer: only reads follow.
    const later = record.calls.slice(installed);
    expect(later.length).toBeGreaterThan(0);
    expect(later.some((call: Call) => call.role === "viewer")).toBe(true);
    for (const c of later) {
      expect([
        "state",
        "container",
        "grant",
        "version",
        "journal",
      ]).not.toContain(c.role);
      if (c.role === "viewer") expect(c.method).toBe("GET");
      expect(c.path.endsWith(":access")).toBe(false);
    }
    expect(record.rejected).toBeEmpty();
  },
  timeout
);

test(
  "two same-commit installed PRs in one sandbox stay distinct and never read each other's record",
  async () => {
    const [a, b] = firstPreviewPair({ installed: true });
    expect(a.sandbox).toBe(b.sandbox);
    expect(a.ledger.versions).toHaveLength(0);
    expect(a.pr.head.sha).toBe(b.pr.head.sha);
    const {
      published: [first, second],
    } = await publishPreviewPair([a, b]);
    expect(first.observed.generation).not.toBe(second.observed.generation);
    const [left, right] = await Promise.all([
      firstCoverage(a),
      firstCoverage(b),
    ]);
    const ra = a.publication.provisioned.record;
    const rb = b.publication.provisioned.record;
    expect(ra.identity.name).not.toBe(rb.identity.name);
    expect(ra.viewerToken).not.toBe(rb.viewerToken);
    expect(ra.rejected).toBeEmpty();
    expect(rb.rejected).toBeEmpty();
    expect(left.target.deployment_id).toBe(a.deploymentId);
    expect(right.target.deployment_id).toBe(b.deploymentId);
    expect(left.target.generation).toBe(first.observed.generation);
    expect(right.target.generation).toBe(second.observed.generation);
    const before = a.sandbox.writes.length;
    for (const [own, other] of [
      [left, right],
      [right, left],
    ]) {
      expect(own.owners).toHaveLength(2);
      expect(await planRequestedPreviewE2E(own.input)).toMatchObject({
        reason: "shared-head",
      });
      expect(
        await verifyPreviewMigration({
          ...own.sample.options,
          bindingJournalToken: other.sample.options.bindingJournalToken,
        })
      ).toEqual(unknown);
      expect((await verifyPreviewMigration(own.sample.options)).state).toBe(
        "verified"
      );
    }
    expect(a.sandbox.writes).toHaveLength(before);
    for (const record of [ra, rb]) {
      expect(record.rejected.length).toBeGreaterThan(0);
      for (const call of record.rejected) {
        expect(call).toMatchObject({ role: "foreign", method: "GET" });
      }
    }
  },
  timeout
);

test(
  "a live installation drift after the first publication blocks dispatch and the status",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    await publishFirstPreview(world);
    const coverage = await firstCoverage(world);
    const { record } = world.publication.provisioned;
    const policy = () =>
      world.sandbox.sandbox.secrets.get(record.identity.name).accessPolicy;
    const pinned = policy().etag;
    const migrated = migrationRequest(
      coverage.sample.options,
      world.desired,
      world.journal
    );
    expect((await migrateRequestedPreview(migrated.options)).state).toBe(
      "migrated"
    );
    const ready = { ...coverage, migrated };

    policy().etag = '"drifted"';
    const blocked = await dispatchFixture(ready);
    expect((await dispatchRequestedPreviewE2E(blocked.options)).state).toBe(
      "unknown"
    );
    expect(blocked.posts).toBeEmpty();

    policy().etag = pinned;
    const run = await publishFixture("success", ready, world.journal);
    expect(run.posts).toHaveLength(1);
    policy().etag = '"drifted"';
    expect(await publishPreviewE2EStatus(run.writer)).toEqual({
      state: "unknown",
      reason: "status-unverified",
    });
    expect(run.status.posts).toBeEmpty();
  },
  timeout
);

test("the cold-start fixture stays on its default runtime handoff", () => {
  const world = firstPublicationWorld(1);
  expect(world.installed).toBeFalsy();
});
