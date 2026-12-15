import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { leaseQuery, poolName, readPreviewLease } from "./branch-lease.mjs";
import { createLeaseQuery } from "./coordinator-reader.mjs";

const branch = "feat/preview";
const primary = "SELECT NOT pg_catalog.pg_is_in_recovery() AS primary_server";
const steps = ["connect", "BEGIN READ ONLY", "SET LOCAL statement_timeout = '5s'", primary, leaseQuery, "ROLLBACK", "end"];
const owner = {
  repository: "Deskohub/deskohub-site", run_id: "818", run_attempt: "1", preview_branch: branch,
};
const fixture = ({ fail, disconnect, servers = [{ primary_server: true }] } = {}) => {
  const calls = [];
  const connect = async () => {
    const client = new EventEmitter();
    const history = [];
    calls.push(history);
    const step = (name) => {
      history.push(name);
      if (name === disconnect) client.emit("error", new Error("connection lost"));
      if (name === fail) throw new Error("private provider error");
    };
    step("connect");
    return Object.assign(client, {
      async query(sql, values) {
        step(sql);
        if (sql === primary) return { rows: servers };
        if (sql === leaseQuery) {
          const [pool_name, preview_branch] = values;
          return { rows: [{ ...owner, pool_name, preview_branch, shard_count: 3, allocated_shard: 1, acquired: true }] };
        }
      },
      end: () => step("end"),
    });
  };
  return { calls, query: createLeaseQuery({ connect }) };
};

test("concurrent inspections each use a fresh read-only transaction on the primary", async () => {
  const { calls, query } = fixture();
  const branches = [branch, branch + "-2", branch];
  assert.deepEqual(await Promise.all(branches.map((branch) => readPreviewLease({ branch, query }))),
    branches.map((preview_branch) => ({ ...owner, preview_branch })));
  assert.deepEqual(calls, branches.map(() => steps));
});

test("only the fixed coordinator statement, pool and canonical branch can open a client", async () => {
  assert.equal(createLeaseQuery(), undefined);
  const { calls, query } = fixture();
  for (const [sql, values] of [
    ["SELECT 1", [poolName, branch]], [leaseQuery, ["other", branch]],
    [leaseQuery, [poolName, "main"]], [leaseQuery, [poolName, branch, "extra"]], [leaseQuery, null],
  ]) assert.equal(await query(sql, values), undefined);
  assert.deepEqual(calls, []);
});

test("a replica or ambiguous server response never supplies ownership", async () => {
  for (const servers of [[], [{ primary_server: false }], [{ primary_server: "true" }], [{}, {}], null]) {
    const { calls, query } = fixture({ servers });
    assert.equal(await readPreviewLease({ branch, query }), undefined);
    assert.deepEqual(calls[0], steps.filter((step) => step !== leaseQuery));
  }
});

test("failures including rollback or disconnect discard evidence and never retry", async () => {
  for (const fail of steps) {
    const { calls, query } = fixture({ fail });
    assert.equal(await query(leaseQuery, [poolName, branch]), undefined);
    assert.equal(calls.length, 1);
    const index = steps.indexOf(fail);
    const expected = steps.slice(0, index + 1);
    if (index > 0) expected.push(...steps.slice(Math.max(index + 1, steps.length - 2)));
    assert.deepEqual(calls[0], expected);
  }
});

test("an asynchronous client error invalidates even a successful query", async () => {
  for (const disconnect of [leaseQuery, "ROLLBACK", "end"]) {
    const { calls, query } = fixture({ disconnect });
    assert.equal(await readPreviewLease({ branch, query }), undefined);
    assert.deepEqual(calls, [steps]);
  }
});
