import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { readPreviewLease } from "./branch-lease.mjs";

const coordinationSource = (file) =>
  readFileSync(new URL(`../../../apps/deskohub-workspace/e2e/coordination/${file}`, import.meta.url), "utf8");

const [, allocatorPool] = coordinationSource("allocation.ts").match(
  /^export const allocationPoolName = "([^"]+)";$/m,
);

const repository = "Deskohub/deskohub-site";

/** A synthetic acquired request row, as the lease read selects it. */
const held = (overrides = {}) => ({
  pool_name: allocatorPool,
  shard_count: 3,
  repository,
  run_id: "9000000001",
  run_attempt: "1",
  preview_branch: "feat/synthetic-a",
  allocated_shard: 1,
  acquired: true,
  ...overrides,
});

/** Answers every read with these rows and records each call. */
const fixedQuery = (rows) => {
  const calls = [];
  const query = async (sql, values) => {
    calls.push({ sql, values });
    return { rows };
  };
  return { calls, query };
};

/**
 * A synthetic coordination store that applies the read's parameters the way
 * the allocator's tables would: the pool must exist, and only acquired
 * requests of that pool and branch come back.
 */
const storeQuery = ({ pools, requests }) => {
  const calls = [];
  const query = async (sql, values) => {
    calls.push({ sql, values });
    const [pool, branch] = values;
    const shardCount = pools.get(pool);
    if (shardCount === undefined) return { rows: [] };
    return {
      rows: requests
        .filter((request) => request.pool_name === pool && request.preview_branch === branch)
        .filter((request) => request.allocated_shard !== null)
        .map(({ acquired_at, ...request }) => ({
          ...request,
          shard_count: shardCount,
          acquired: acquired_at !== null,
        })),
    };
  };
  return { calls, query };
};

const request = (overrides) => ({
  pool_name: allocatorPool,
  repository,
  run_id: "9000000001",
  run_attempt: "1",
  preview_branch: "feat/synthetic-a",
  allocated_shard: null,
  acquired_at: null,
  ...overrides,
});

describe("readPreviewLease", () => {
  test("reads the allocator's pool and tables once, without locks or writes", async () => {
    const { calls, query } = fixedQuery([held()]);
    assert.deepEqual(await readPreviewLease({ branch: "feat/synthetic-a", query }), {
      repository,
      run_id: "9000000001",
      run_attempt: "1",
      preview_branch: "feat/synthetic-a",
    });
    assert.equal(calls.length, 1);
    const [{ sql, values }] = calls;
    assert.deepEqual(values, [allocatorPool, "feat/synthetic-a"]);
    assert.doesNotMatch(sql, /\b(for\s+(update|share|no key update|key share)|lock|insert|update|delete|upsert|merge|truncate|set)\b/i);
    assert.doesNotMatch(sql, /feat\/synthetic-a|dotypos-sandbox/);

    // Guards against drift from the allocator's schema.
    const schema = coordinationSource("schema.ts");
    assert.match(schema, /pgSchema\("workspace_e2e_coordination"\)/);
    assert.match(sql, /from workspace_e2e_coordination\.allocation_requests\b/);
    assert.match(sql, /join workspace_e2e_coordination\.allocation_pools\b/);
    for (const table of ["allocation_pools", "allocation_requests"]) {
      assert.match(schema, new RegExp(`^\\s*"${table}",$`, "m"));
    }
    for (const column of [
      "pool_name",
      "run_id",
      "run_attempt",
      "preview_branch",
      "allocated_shard",
      "acquired_at",
      "shard_count",
    ]) {
      assert.match(schema, new RegExp(`\\("${column}"`));
      assert.match(sql, new RegExp(`\\.${column}\\b`));
    }
    assert.match(schema, /repository: text\(\)\.notNull\(\)/);
    assert.match(schema, /name: text\(\)\.primaryKey\(\)/);
  });

  test("names each concurrent PR's own holder and skips its waiting requests", async () => {
    const { calls, query } = storeQuery({
      pools: new Map([[allocatorPool, 3], ["synthetic-other-pool", 3]]),
      requests: [
        request({ run_id: "9000000001", allocated_shard: 2, acquired_at: "t" }),
        request({ run_id: "9000000002" }),
        request({ run_id: "9000000003", preview_branch: "feat/synthetic-b", allocated_shard: 1, acquired_at: "t" }),
        request({ run_id: "9000000004", run_attempt: "2", preview_branch: "feat/synthetic-c", allocated_shard: 3, acquired_at: "t" }),
        request({ run_id: "9000000005", preview_branch: "feat/synthetic-d" }),
        request({
          pool_name: "synthetic-other-pool",
          run_id: "9000000006",
          preview_branch: "feat/synthetic-e",
          allocated_shard: 1,
          acquired_at: "t",
        }),
      ],
    });
    const leases = await Promise.all(
      ["feat/synthetic-a", "feat/synthetic-b", "feat/synthetic-c", "feat/synthetic-d", "feat/synthetic-e"].map(
        (branch) => readPreviewLease({ branch, query }),
      ),
    );
    assert.deepEqual(leases, [
      { repository, run_id: "9000000001", run_attempt: "1", preview_branch: "feat/synthetic-a" },
      { repository, run_id: "9000000003", run_attempt: "1", preview_branch: "feat/synthetic-b" },
      { repository, run_id: "9000000004", run_attempt: "2", preview_branch: "feat/synthetic-c" },
      undefined,
      undefined,
    ]);
    assert.equal(calls.length, 5);
  });

  test("finds no lease when the pool is not provisioned", async () => {
    const { query } = storeQuery({
      pools: new Map(),
      requests: [request({ allocated_shard: 1, acquired_at: "t" })],
    });
    assert.equal(await readPreviewLease({ branch: "feat/synthetic-a", query }), undefined);
  });

  const refused = {
    "no row": [],
    "two holders": [held(), held({ run_id: "9000000002", allocated_shard: 2 })],
    "a waiting request": [held({ allocated_shard: null, acquired: false })],
    "a shard without acquisition": [held({ acquired: false })],
    "an acquisition without a shard": [held({ allocated_shard: null })],
    "a foreign pool": [held({ pool_name: "synthetic-other-pool" })],
    "a foreign branch": [held({ preview_branch: "feat/synthetic-b" })],
    "a branchless request": [held({ preview_branch: null })],
    "a shard beyond the pool": [held({ allocated_shard: 4 })],
    "a zero shard": [held({ allocated_shard: 0 })],
    "a fractional shard": [held({ allocated_shard: 1.5 })],
    "a string shard": [held({ allocated_shard: "1" })],
    "an empty pool": [held({ shard_count: 0, allocated_shard: 0 })],
    "a numeric run ID": [held({ run_id: 9000000001 })],
    "a zero run ID": [held({ run_id: "0" })],
    "a padded run ID": [held({ run_id: "09000000001" })],
    "a signed run attempt": [held({ run_attempt: "-1" })],
    "a numeric run attempt": [held({ run_attempt: 1 })],
    "an empty repository": [held({ repository: "" })],
    "a repository without an owner": [held({ repository: "deskohub-site" })],
    "a repository URL": [held({ repository: "https://github.com/Deskohub/deskohub-site" })],
    "a missing column": [(({ acquired, ...row }) => row)(held())],
    "an extra column": [held({ queue_position: 1 })],
    "an array row": [[held()]],
    "a null row": [null],
  };
  for (const [name, rows] of Object.entries(refused)) {
    test(`refuses ${name}`, async () => {
      const { query } = fixedQuery(rows);
      assert.equal(await readPreviewLease({ branch: "feat/synthetic-a", query }), undefined);
    });
  }

  test("refuses malformed results and failed reads", async () => {
    for (const result of [undefined, null, {}, { rows: {} }, { rows: "x" }, [held()]]) {
      assert.equal(await readPreviewLease({ branch: "feat/synthetic-a", query: async () => result }), undefined);
    }
    assert.equal(
      await readPreviewLease({
        branch: "feat/synthetic-a",
        query: async () => {
          throw new Error("synthetic outage");
        },
      }),
      undefined,
    );
    assert.equal(
      await readPreviewLease({
        branch: "feat/synthetic-a",
        query: () => {
          throw new Error("synthetic synchronous failure");
        },
      }),
      undefined,
    );
  });

  test("refuses without a query or a valid branch, before reading", async () => {
    assert.equal(await readPreviewLease(), undefined);
    assert.equal(await readPreviewLease({ branch: "feat/synthetic-a" }), undefined);
    assert.equal(await readPreviewLease({ branch: "feat/synthetic-a", query: "select 1" }), undefined);
    for (const branch of [undefined, null, 1, "", "main", "e2e/nightly", "refs/heads/feat/synthetic-a", "x".repeat(256)]) {
      const { calls, query } = fixedQuery([held({ preview_branch: branch })]);
      assert.equal(await readPreviewLease({ branch, query }), undefined);
      assert.equal(calls.length, 0);
    }
  });
});
