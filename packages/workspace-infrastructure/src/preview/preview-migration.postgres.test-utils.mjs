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

async function migrate(input, sql) {
  const result = await verifyPreviewMigration({ ...input, connectCoordinator });
  if (result.state !== "verified") return;
  const name = databaseNames.get(new URL(Redacted.value(input.direct)).hostname);
  assert.ok(name);
  await query(await connect(name), sql);
  return result;
}

const { start, mock, suite, change } = migrationFixture();
const a = await start(1);
const b = await start(2);
const [first, second] = await Promise.all([
  migrate(a.options, "create table units (quantity integer not null)"),
  migrate(b.options, "create table units (quantity text not null)"),
]);
assert.equal(first.pr_number, 1);
assert.equal(second.pr_number, 2);
assert.equal(first.head_sha, second.head_sha);
assert.notEqual(first.generation, second.generation);
const inA = sql => connect(coordinator + "_a").then(client => query(client, sql));
const inB = sql => connect(coordinator + "_b").then(client => query(client, sql));
await Promise.all([
  inA("insert into units values (11)"),
  inB("insert into units values ('synthetic')"),
]);

// An attempt to use the other PR's pair must never reach either database.
const forbidden = "insert into units values (99)";
assert.equal(await migrate({ ...a.options, ...connectionsFor(2) }, forbidden), undefined);
const handoff = await drainServingPreview({ ...await change(a.run), mock, suite });
const stage = await afterMoves(handoff);
for (const step of ["api-access", "frontend-access", "publishing"]) {
  assert.deepEqual(await reopenUpdatedPreview(stage.options), { state: "access-restored", step });
}
const updated = { ...stage.options, ...connectionsFor(1) };
assert.equal(await migrate(a.options, forbidden), undefined);
const third = await migrate(updated, "alter table units add column changed boolean not null default true");
assert.equal(third.pr_number, 1);
assert.notEqual(third.generation, first.generation);
assert.notEqual(third.head_sha, first.head_sha);

// A cancellation while the frontend responds releases only this branch.
let released = false;
stage.now.probe = async (url, init, frontend) => {
  const result = await frontend.sendFrontend(url, init);
  const owners = await query(await connectCoordinator(),
    "delete from workspace_e2e_coordination.allocation_requests where run_id = 501 returning preview_branch");
  assert.deepEqual(owners, [{ preview_branch: "feat/pr-1" }]);
  released = true;
  return result;
};
assert.equal(await migrate(updated, forbidden), undefined);
assert.ok(released);
assert.deepEqual(await verifyPreviewMigration({ ...b.options, connectCoordinator }), second);
assert.deepEqual(await inA("select * from units"), [{ quantity: 11, changed: true }]);
assert.deepEqual(await inB("select * from units"), [{ quantity: "synthetic" }]);
console.log("verified");
