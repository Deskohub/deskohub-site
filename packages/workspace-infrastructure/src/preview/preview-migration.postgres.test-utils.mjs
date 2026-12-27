// Invoked only by branch-lease.postgres.test.mjs. The simulated Neon
// endpoints map to two disposable databases on that test's loopback server.
// Do not pass an endpoint or a provider connection to the pg driver.
import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { connection, pgClient } from "../../../../.github/actions/workspace-backend-preview/preview-postgres.test-utils.mjs";
import { firstPreviewPair, publishPreviewPair } from "./first-preview-publication.test-utils.mjs";
import { pushFirstPreview } from "./first-preview-update.test-utils.mjs";
import { connectionsFor, migrationSample } from "./verify-preview-migration.test-utils.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewDatabaseEndpoint } from "../../../workspace-cloud-run/src/preview-identity.mjs";
import { migrationRequest } from "./migrate-requested-preview.test-utils.mjs";
import { inspectRequestedMigration, migrateRequestedPreview } from "./migrate-requested-preview.mjs";
import { isPreviewMetadataRead } from "./preview-review.test-utils.mjs";
import { reviewInstalledValidation } from "./review-installed-validation.mjs";
import { validationHarness } from "./review-installed-validation.test-utils.mjs";
import { verifyPreviewMigration } from "./verify-preview-migration.mjs";

const coordinator = process.argv[2];
assert.match(coordinator, /^workspace_preview_lease_[1-9][0-9]*_[a-f0-9]{12}$/);
const Client = pgClient();
const connect = async name => {
  const client = new Client(connection(name));
  await client.connect();
  return client;
};
const connectCoordinator = () => connect(coordinator);
const databaseNames = new Map([
  ["ep-pr-1.eu-central-1.aws.neon.tech", coordinator + "_a"],
  ["ep-pr-2.eu-central-1.aws.neon.tech", coordinator + "_b"],
]);

async function query(client, sql) {
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

const scenario = process.argv[3];
assert.ok(scenario === "update" || scenario === "cancel" || scenario === "installed");
const cancel = scenario === "cancel";
const installed = scenario === "installed";
const pair = await publishPreviewPair(firstPreviewPair({ installed }));
const records = pair.original.journal;
assert.equal(records, pair.sibling.journal);
const integer = [["quantity", "integer", "NO", null]];
const text = [["quantity", "text", "NO", null]];
const extended = [...integer, ["changed", "boolean", "NO", "true"]];
const catalog = `select column_name, data_type, is_nullable, column_default
  from information_schema.columns where table_schema='public' and table_name='units'
  order by ordinal_position`;
const schema = async client => evidenceDigest((await client.query({ text: catalog, rowMode: "array" })).rows);
const unverified = { state: "unknown", reason: "migration-unverified" };
const refused = { state: "refused", reason: "migration-unverified" };
const writerRoles = new Set(["state", "container", "grant", "version", "journal"]);

const release = async () => {
  const owners = await query(await connectCoordinator(),
    "delete from workspace_e2e_coordination.allocation_requests where run_id = 501 returning preview_branch");
  assert.deepEqual(owners, [{ preview_branch: "feat/pr-1" }]);
};

// The only adapter in this test accepts a plan fixed in this file. It
// checks the observed schema again inside the same local transaction as
// the DDL. Other readers receive just the digest and writer fingerprint.
function localMigration(input, desired, sql, before, after, beforeWrite) {
  const sample = migrationRequest({ ...input, connectCoordinator }, desired, records);
  const { migration } = sample.options;
  const name = databaseNames.get(new URL(Redacted.value(input.direct)).hostname);
  assert.ok(name);
  const writer_endpoint = previewDatabaseEndpoint(Redacted.value(input.direct));
  const plan = { plan_digest: evidenceDigest({ sql }), before_digest: evidenceDigest(before), after_digest: evidenceDigest(after) };
  migration.plan = plan;
  migration.readSchema = async () => {
    const client = await connect(name);
    try {
      return { writer_endpoint, schema_digest: await schema(client) };
    } finally {
      await client.end();
    }
  };
  migration.apply = async (permission, recheck) => {
    assert.equal(permission.writer_endpoint, writer_endpoint);
    assert.equal(permission.plan_digest, plan.plan_digest);
    const client = await connect(name);
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '2s'");
      if (before.length) await client.query("lock table units in access exclusive mode");
      assert.equal(await schema(client), plan.before_digest);
      await beforeWrite?.();
      if (!await recheck()) {
        await client.query("rollback");
        return;
      }
      await client.query(sql);
      assert.equal(await schema(client), plan.after_digest);
      await client.query("commit");
      sample.applied.push(permission);
      return { writer_endpoint, ...plan };
    } finally {
      await client.end();
    }
  };
  return sample;
}

const [a, b] = [pair.original, pair.sibling].map(journey =>
  migrationSample(journey.publication.provisioned, journey.pr, records));
const firstA = localMigration(a.options, a.run.desired, "create table units (quantity integer not null)", [], integer, cancel ? release : undefined);
const firstB = localMigration(b.options, b.run.desired, "create table units (quantity text not null)", [], text);
const hold = task => migrateRequestedPreview(task.options);
const inA = sql => connect(coordinator + "_a").then(client => query(client, sql));
const inB = sql => connect(coordinator + "_b").then(client => query(client, sql));

async function cancelled(first) {
  assert.deepEqual(first, unverified);
  assert.deepEqual(firstA.uploads, ["intent"]);
  assert.equal(firstA.applied.length, 0);
  assert.equal(firstA.object("confirmed").live, undefined);
  assert.deepEqual(await inA(catalog), []);
  await inB("insert into units values ('synthetic')");
  assert.deepEqual(await inB("select * from units"), [{ quantity: "synthetic" }]);
  assert.deepEqual(await hold(firstA), unverified);
  assert.equal(firstA.applied.length, 0);
}

async function update(first, second) {
  assert.equal(first.state, "migrated");
  assert.equal(first.pr_number, 1);
  assert.equal(first.head_sha, second.head_sha);
  assert.notEqual(first.generation, second.generation);
  assert.deepEqual(await hold(firstA), unverified);
  assert.equal(firstA.applied.length, 1);
  assert.deepEqual(await inspectRequestedMigration(firstA.options), { ...first, state: "confirmed" });
  await Promise.all([
    inA("insert into units values (11)"),
    inB("insert into units values ('synthetic')"),
  ]);

  const swapped = localMigration({ ...a.options, ...connectionsFor(2) }, a.run.desired,
    "insert into units values ('wrong branch')", text, text);
  assert.deepEqual(await hold(swapped), unverified);
  assert.equal(swapped.applied.length, 0);
  const { pushed: { reopening: stage, deploymentId } } = await pushFirstPreview(pair);
  assert.equal(firstA.entry("confirmed").vercel_deployment_id, pair.original.deploymentId);
  assert.equal(firstB.entry("confirmed").vercel_deployment_id, pair.sibling.deploymentId);
  const updated = { ...stage.options, ...connectionsFor(1) };
  assert.deepEqual(await inspectRequestedMigration(firstA.options), unverified);
  const next = localMigration(updated, stage.prior.desired,
    "alter table units add column changed boolean not null default true", integer, extended);
  const third = await hold(next);
  assert.equal(third.state, "migrated");
  assert.equal(third.pr_number, 1);
  assert.notEqual(third.generation, first.generation);
  assert.notEqual(third.head_sha, first.head_sha);
  assert.equal(next.applied.length, 1);
  assert.equal(next.entry("confirmed").vercel_deployment_id, deploymentId);
  assert.deepEqual(await inspectRequestedMigration(next.options), { ...third, state: "confirmed" });

  let released = false;
  stage.now.probe = async (url, init, frontend) => {
    const result = await frontend.sendFrontend(url, init);
    await release();
    released = true;
    return result;
  };
  assert.deepEqual(await inspectRequestedMigration(next.options), unverified);
  assert.ok(released);
  assert.deepEqual(await inspectRequestedMigration(firstB.options), { ...second, state: "confirmed" });
  const sibling = await verifyPreviewMigration({ ...b.options, connectCoordinator });
  assert.equal(sibling.state, "verified");
  assert.equal(sibling.generation, second.generation);
  assert.deepEqual(await inA("select * from units"), [{ quantity: 11, changed: true }]);
  assert.deepEqual(await inB("select * from units"), [{ quantity: "synthetic" }]);
}

async function installedValidation() {
  assert.equal(pair.original.pr.head.sha, pair.sibling.pr.head.sha);
  const [publishedA, publishedB] = pair.published;
  assert.notEqual(publishedA.observed.generation, publishedB.observed.generation);
  const reviewA = validationHarness(firstA.options, {
    connections: connectionsFor(1),
    migrationSource: firstA.options.migration,
  });
  const reviewB = validationHarness(firstB.options, {
    connections: connectionsFor(2),
    migrationSource: firstB.options.migration,
  });
  const sandboxWritesBefore = pair.original.sandbox.writes.length;
  const recordReads = [pair.original, pair.sibling].map(journey => ({
    record: journey.publication.provisioned.record,
    start: journey.publication.provisioned.record.calls.length,
  }));
  const assertNoInspectionWrites = (uploadsA, uploadsB, applied) => {
    assert.equal(reviewA.transport.writes.length, 0);
    assert.equal(reviewB.transport.writes.length, 0);
    assert.equal(pair.original.sandbox.writes.length, sandboxWritesBefore);
    assert.equal(firstA.uploads.length, uploadsA);
    assert.equal(firstB.uploads.length, uploadsB);
    assert.equal(firstA.applied.length, applied);
    assert.equal(firstB.applied.length, applied);
    for (const { record, start } of recordReads) {
      const later = record.calls.slice(start);
      assert.ok(later.some(call => call.role === "viewer"));
      assert.ok(later.every(isPreviewMetadataRead));
      assert.ok(!later.some(call => writerRoles.has(call.role)));
      assert.equal(record.rejected.length, 0);
    }
  };

  const targetFor = (prNumber, journey, published) => ({
    state: "verified",
    pr_number: prNumber,
    head_sha: journey.pr.head.sha,
    generation: published.observed.generation,
    flows: "admin",
    run_e2e: true,
  });
  const expectedTargetA = targetFor(1, pair.original, publishedA);
  const expectedTargetB = targetFor(2, pair.sibling, publishedB);
  const [targetA, targetB] = await Promise.all([
    reviewInstalledValidation(reviewA.migrationTarget()),
    reviewInstalledValidation(reviewB.migrationTarget()),
  ]);
  assert.deepEqual(targetA, expectedTargetA);
  assert.deepEqual(targetB, expectedTargetB);
  assert.deepEqual(await Promise.all([
    reviewInstalledValidation(reviewA.migrationConfirmation()),
    reviewInstalledValidation(reviewB.migrationConfirmation()),
  ]), [refused, refused]);
  assert.ok(reviewA.calls.sessions > 0 && reviewB.calls.sessions > 0);
  assert.ok(reviewA.calls.probes > 0 && reviewB.calls.probes > 0);
  assertNoInspectionWrites(0, 0, 0);
  assert.deepEqual(await inA(catalog), []);
  assert.deepEqual(await inB(catalog), []);

  const [first, second] = await Promise.all([hold(firstA), hold(firstB)]);
  assert.deepEqual(first, {
    state: "migrated",
    pr_number: 1,
    head_sha: targetA.head_sha,
    generation: targetA.generation,
  });
  assert.deepEqual(second, {
    state: "migrated",
    pr_number: 2,
    head_sha: targetB.head_sha,
    generation: targetB.generation,
  });
  assert.equal(firstA.applied.length, 1);
  assert.equal(firstB.applied.length, 1);
  assert.equal(firstA.entry("confirmed").vercel_deployment_id, pair.original.deploymentId);
  assert.equal(firstB.entry("confirmed").vercel_deployment_id, pair.sibling.deploymentId);

  const uploadsA = firstA.uploads.length;
  const uploadsB = firstB.uploads.length;
  reviewA.resetCalls();
  reviewB.resetCalls();

  const expectedConfirmedA = { ...first, state: "confirmed" };
  const expectedConfirmedB = { ...second, state: "confirmed" };
  assert.deepEqual(await Promise.all([
    reviewInstalledValidation(reviewA.migrationTarget()),
    reviewInstalledValidation(reviewB.migrationTarget()),
    reviewInstalledValidation(reviewA.migrationConfirmation()),
    reviewInstalledValidation(reviewB.migrationConfirmation()),
  ]), [expectedTargetA, expectedTargetB, expectedConfirmedA, expectedConfirmedB]);
  assert.ok(reviewA.calls.schemaReads > 0 && reviewB.calls.schemaReads > 0);
  assert.deepEqual(await Promise.all([
    reviewInstalledValidation(reviewA.migrationConfirmation(connectionsFor(2))),
    reviewInstalledValidation(reviewA.migrationConfirmation({ migration: reviewB.migrationConfirmation().migration })),
    reviewInstalledValidation(reviewB.migrationConfirmation({ migration: reviewA.migrationConfirmation().migration })),
  ]), [refused, refused, refused]);
  assertNoInspectionWrites(uploadsA, uploadsB, 1);

  assert.deepEqual(await inA(catalog), [
    { column_name: "quantity", data_type: "integer", is_nullable: "NO", column_default: null },
  ]);
  assert.deepEqual(await inB(catalog), [
    { column_name: "quantity", data_type: "text", is_nullable: "NO", column_default: null },
  ]);
  await Promise.all([
    inA("insert into units values (11)"),
    inB("insert into units values ('synthetic')"),
  ]);
  assert.deepEqual(await inA("select * from units"), [{ quantity: 11 }]);
  assert.deepEqual(await inB("select * from units"), [{ quantity: "synthetic" }]);

  await release();
  assert.deepEqual(await Promise.all([
    reviewInstalledValidation(reviewA.migrationTarget()),
    reviewInstalledValidation(reviewA.migrationConfirmation()),
    reviewInstalledValidation(reviewB.migrationTarget()),
    reviewInstalledValidation(reviewB.migrationConfirmation()),
  ]), [refused, refused, expectedTargetB, expectedConfirmedB]);
  assertNoInspectionWrites(uploadsA, uploadsB, 1);
}

if (installed) {
  await installedValidation();
} else {
  const [first, second] = await Promise.all([hold(firstA), hold(firstB)]);
  assert.equal(second.state, "migrated");
  assert.equal(second.pr_number, 2);
  assert.equal(firstB.applied.length, 1);
  assert.deepEqual(await inspectRequestedMigration(firstB.options), { ...second, state: "confirmed" });
  if (cancel) await cancelled(first);
  else await update(first, second);
}
console.log("verified");
