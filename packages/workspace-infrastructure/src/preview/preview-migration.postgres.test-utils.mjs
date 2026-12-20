// Invoked only by branch-lease.postgres.test.mjs. The simulated Neon
// endpoints map to two disposable databases on that test's loopback server.
// Do not pass an endpoint or a provider connection to the pg driver.
import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { connection, pgClient } from "../../../../.github/actions/workspace-backend-preview/preview-postgres.test-utils.mjs";
import { drainServingPreview } from "./preview-change-handoff.test-utils.mjs";
import { afterMoves } from "./reopen-updated-preview.test-utils.mjs";
import { reopenUpdatedPreview } from "./reopen-updated-preview.mjs";
import { connectionsFor, migrationFixture } from "./verify-preview-migration.test-utils.mjs";
import { timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { previewDatabaseEndpoint } from "../../../workspace-cloud-run/src/preview-identity.mjs";
import { migrationRequest } from "./migrate-requested-preview.test-utils.mjs";
import { inspectRequestedMigration, migrateRequestedPreview } from "./migrate-requested-preview.mjs";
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

const records = timedRecordWorld();
const integer = [["quantity", "integer", "NO", null]];
const text = [["quantity", "text", "NO", null]];
const extended = [...integer, ["changed", "boolean", "NO", "true"]];
const catalog = `select column_name, data_type, is_nullable, column_default
  from information_schema.columns where table_schema='public' and table_name='units'
  order by ordinal_position`;
const schema = async client => evidenceDigest((await client.query({ text: catalog, rowMode: "array" })).rows);
const unverified = { state: "unknown", reason: "migration-unverified" };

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

const { start, mock, suite, change } = migrationFixture();
const a = await start(1);
const b = await start(2);
const cancel = process.argv[3] === "cancel";
const firstA = localMigration(a.options, a.run.desired, "create table units (quantity integer not null)", [], integer, cancel ? release : undefined);
const firstB = localMigration(b.options, b.run.desired, "create table units (quantity text not null)", [], text);
const hold = task => migrateRequestedPreview(task.options);
const [first, second] = await Promise.all([hold(firstA), hold(firstB)]);
assert.equal(second.state, "migrated");
assert.equal(second.pr_number, 2);
assert.equal(firstB.applied.length, 1);
assert.deepEqual(await inspectRequestedMigration(firstB.options), { ...second, state: "confirmed" });
const inA = sql => connect(coordinator + "_a").then(client => query(client, sql));
const inB = sql => connect(coordinator + "_b").then(client => query(client, sql));

async function cancelled() {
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

async function update() {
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
  const handoff = await drainServingPreview({ ...await change(a.run), mock, suite });
  const stage = await afterMoves(handoff);
  for (const step of ["api-access", "frontend-access", "publishing"]) {
    assert.deepEqual(await reopenUpdatedPreview(stage.options), { state: "access-restored", step });
  }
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

if (cancel) await cancelled();
else await update();
console.log("verified");
