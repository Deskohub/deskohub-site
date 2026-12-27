// readPreviewLease against a real coordination store.
//
// Runs only when WORKSPACE_PREVIEW_TEST_PG_PORT names a loopback PostgreSQL
// port, such as the `workspace` service container in CI. The test creates
// its own coordinator and preview databases, applies the real allocator
// migrations to the coordinator and drops the databases afterwards.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readPreviewLease } from "./branch-lease.mjs";
import { createLeaseQuery } from "./coordinator-reader.mjs";
import { connection, pgClient, port } from "./preview-postgres.test-utils.mjs";

const coordination = new URL("../../../apps/deskohub-workspace/e2e/coordination/", import.meta.url);
const [, allocatorPool] = readFileSync(new URL("allocation.ts", coordination), "utf8").match(
  /^export const allocationPoolName = "([^"]+)";$/m,
);

const database = `workspace_preview_lease_${process.pid}_${randomBytes(6).toString("hex")}`;

/** Every coordination migration statement, in the order drizzle applies them. */
const migrationStatements = () => {
  const directory = new URL("migrations/", coordination);
  return readdirSync(directory)
    .sort()
    .flatMap((migration) =>
      readFileSync(new URL(`${migration}/migration.sql`, directory), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean),
    );
};

const repository = "Deskohub/deskohub-site";
const otherPool = "synthetic-other-pool";
const maxBigint = "9223372036854775807";
const maxInteger = "2147483647";
const leaseTable = /\bworkspace_e2e_coordination\.allocation_requests\b/;

describe("readPreviewLease against real PostgreSQL", { skip: port === undefined && "WORKSPACE_PREVIEW_TEST_PG_PORT is unset" }, () => {
  /** A client to the disposable database for seeding, outside the reader. */
  let store;
  let Client;
  let created = false;
  /** Every client `connect` handed to the reader, with what it saw. */
  let opened = [];

  const run = (sql, values) => store.query(sql, values);

  /**
   * Opens a fresh client to the disposable database. Before the lease read
   * runs, it asks the same session whether its transaction is read-only,
   * and it keeps the rows the read returned.
   */
  const connect = async () => {
    const client = new Client(connection(database));
    const seen = { ended: false, leaseReads: [] };
    opened.push(seen);
    await client.connect();
    const query = client.query.bind(client);
    const end = client.end.bind(client);
    client.query = async (...args) => {
      const [first] = args;
      const text = typeof first === "string" ? first : first?.text;
      if (typeof text !== "string" || !leaseTable.test(text)) return query(...args);
      const {
        rows: [{ read_only, statement_timeout }],
      } = await query("select current_setting('transaction_read_only') as read_only, current_setting('statement_timeout') as statement_timeout");
      const result = await query(...args);
      seen.leaseReads.push({ values: typeof first === "string" ? args[1] : first.values, read_only, statement_timeout, rows: result.rows });
      return result;
    };
    client.end = async (...args) => {
      seen.ended = true;
      return end(...args);
    };
    return client;
  };

  const read = (branch) => readPreviewLease({ branch, query: createLeaseQuery({ connect }) });

  const request = ({
    pool = allocatorPool,
    runId,
    runAttempt = "1",
    branch,
    shard = null,
    preferred = shard ?? 1,
  }) =>
    run(
      `insert into workspace_e2e_coordination.allocation_requests
         (pool_name, repository, run_id, run_attempt, preferred_shard, preview_branch, allocated_shard, acquired_at)
       values ($1, $2, $3::bigint, $4::integer, $5, $6, $7::smallint,
               case when $7::smallint is null then null else clock_timestamp() end)`,
      [pool, repository, runId, runAttempt, preferred, branch, shard],
    );

  const acquire = (runId, runAttempt, shard) =>
    run(
      `update workspace_e2e_coordination.allocation_requests
       set allocated_shard = $3, acquired_at = clock_timestamp()
       where run_id = $1::bigint and run_attempt = $2::integer`,
      [runId, runAttempt, shard],
    );

  const release = (runId, runAttempt) =>
    run(
      `delete from workspace_e2e_coordination.allocation_requests
       where run_id = $1::bigint and run_attempt = $2::integer`,
      [runId, runAttempt],
    );

  const lease = (runId, branch, runAttempt = "1") => ({ repository, run_id: runId, run_attempt: runAttempt, preview_branch: branch });

  before(async () => {
    Client = pgClient();
    const administrator = new Client(connection("workspace"));
    await administrator.connect();
    try {
      await administrator.query(`create database "${database}"`);
      created = true;
    } finally {
      await administrator.end();
    }
    store = new Client(connection(database));
    await store.connect();
    for (const statement of migrationStatements()) await run(statement);
    await run(
      `insert into workspace_e2e_coordination.allocation_pools (name, shard_count) values ($1, 3), ($2, 3)`,
      [allocatorPool, otherPool],
    );
  });

  after(async () => {
    if (!created) return;
    await store?.end().catch(() => {});
    const administrator = new Client(connection("workspace"));
    await administrator.connect();
    try {
      await administrator.query(`drop database if exists "${database}" with (force)`);
    } finally {
      await administrator.end();
    }
  });

  beforeEach(async () => {
    opened = [];
    await run("delete from workspace_e2e_coordination.allocation_requests");
  });

  afterEach(() => {
    // The reader opens one client per read, reads read-only and closes it.
    for (const seen of opened) {
      assert.equal(seen.ended, true);
      for (const leaseRead of seen.leaseReads) {
        assert.equal(leaseRead.read_only, "on");
        assert.equal(leaseRead.statement_timeout, "5s");
      }
    }
  });

  test("names the acquired holder and never a queued request", async () => {
    await request({ runId: "9000000001", branch: "feat/synthetic-a", shard: 1 });
    await request({ runId: "9000000002", branch: "feat/synthetic-a" });
    await request({ runId: "9000000003", branch: "feat/synthetic-b" });

    assert.deepEqual(await read("feat/synthetic-a"), lease("9000000001", "feat/synthetic-a"));
    assert.equal(await read("feat/synthetic-b"), undefined);
    assert.equal(await read("feat/synthetic-unknown"), undefined);
    assert.equal(opened.length, 3);
  });

  test("follows the lease through release and replacement", async () => {
    await request({ runId: "9000000001", branch: "feat/synthetic-a", shard: 2 });
    await request({ runId: "9000000002", branch: "feat/synthetic-a" });
    assert.deepEqual(await read("feat/synthetic-a"), lease("9000000001", "feat/synthetic-a"));

    await release("9000000001", "1");
    assert.equal(await read("feat/synthetic-a"), undefined);

    await acquire("9000000002", "1", 2);
    assert.deepEqual(await read("feat/synthetic-a"), lease("9000000002", "feat/synthetic-a"));

    // A rerun replaces its own failed attempt.
    await release("9000000002", "1");
    await request({ runId: "9000000002", runAttempt: "2", branch: "feat/synthetic-a", shard: 1 });
    assert.deepEqual(await read("feat/synthetic-a"), lease("9000000002", "feat/synthetic-a", "2"));
  });

  test("reads each concurrent branch's own holder", async () => {
    await request({ runId: "9000000001", branch: "feat/synthetic-a", shard: 1 });
    await request({ runId: "9000000002", branch: "feat/synthetic-a" });
    await request({ runId: "9000000003", branch: "feat/synthetic-b", shard: 2 });
    await request({ runId: "9000000004", runAttempt: "3", branch: "feat/synthetic-c", shard: 3 });
    await request({ runId: "9000000005", branch: "feat/synthetic-d" });
    // Another pool's holder of the same branch is not this pool's lease.
    await request({ pool: otherPool, runId: "9000000006", branch: "feat/synthetic-d", shard: 1 });

    await request({ pool: otherPool, runId: "9000000007", branch: "feat/synthetic-a", shard: 2 });

    const branches = ["feat/synthetic-a", "feat/synthetic-b", "feat/synthetic-c", "feat/synthetic-d"];
    assert.deepEqual(await Promise.all(branches.map(read)), [
      lease("9000000001", "feat/synthetic-a"),
      lease("9000000003", "feat/synthetic-b"),
      lease("9000000004", "feat/synthetic-c", "3"),
      undefined,
    ]);
    assert.equal(opened.length, branches.length);
  });

  test("maps the store's column types exactly, up to the largest IDs", async () => {
    await request({ runId: maxBigint, runAttempt: maxInteger, branch: "feat/synthetic-a", shard: 3 });

    assert.deepEqual(await read("feat/synthetic-a"), lease(maxBigint, "feat/synthetic-a", maxInteger));
    const [{ leaseReads }] = opened;
    assert.equal(leaseReads.length, 1);
    const [{ values, rows }] = leaseReads;
    assert.deepEqual(values, [allocatorPool, "feat/synthetic-a"]);
    // bigint and integer IDs arrive as text, smallints as numbers and the
    // acquisition as a boolean, as readPreviewLease requires.
    assert.deepEqual(rows, [
      {
        pool_name: allocatorPool,
        shard_count: 3,
        repository,
        run_id: maxBigint,
        run_attempt: maxInteger,
        preview_branch: "feat/synthetic-a",
        allocated_shard: 3,
        acquired: true,
      },
    ]);
  });

  test("a dropped reader connection discards the lease without crashing", async () => {
    const branch = "feat/synthetic-a";
    await request({ runId: "9000000001", branch, shard: 1 });
    let terminated = false;
    const query = createLeaseQuery({
      connect: async () => {
        const client = await connect();
        const execute = client.query;
        client.query = async (sql, ...args) => {
          if (leaseTable.test(sql)) {
            const { rows } = await run("select pg_terminate_backend($1) as stopped", [client.processID]);
            terminated = rows[0].stopped;
          }
          return execute(sql, ...args);
        };
        return client;
      },
    });
    assert.equal(await readPreviewLease({ branch, query }), undefined);
    assert.equal(terminated, true);
    assert.deepEqual(await read(branch), lease("9000000001", branch));
  });

  // Bun loads the actual controller, Alchemy and both request handlers.
  // Only test-local names and the loopback service port cross this boundary.
  async function exerciseMigrations(scenario) {
    await request({ runId: "501", branch: "feat/pr-1", shard: 1 });
    await request({ runId: "502", branch: "feat/pr-2", shard: 2 });
    const harness = new URL("../../../packages/workspace-infrastructure/src/preview/preview-migration.postgres.test-utils.mjs", import.meta.url);
    const created = [];
    try {
      for (const suffix of ["a", "b"]) {
        const name = database + "_" + suffix;
        await run(`create database "${name}"`);
        created.push(name);
      }
      const { stdout } = await promisify(execFile)("bun", ["--no-env-file", fileURLToPath(harness), database, scenario], {
        cwd: fileURLToPath(new URL("../../", harness)),
        env: { PATH: process.env.PATH, WORKSPACE_PREVIEW_TEST_PG_PORT: String(port) },
        timeout: 180_000,
      });
      assert.equal(stdout.trim(), "verified");
    } finally {
      for (const name of created) await run(`drop database "${name}" with (force)`);
    }
  }

  test("incompatible PR migrations stay isolated under independent branch leases and a one-sided update", () => exerciseMigrations("update"));
  test("cancelling one lease at the database stops that migration and preserves its sibling", () =>
    exerciseMigrations("cancel"));
  test("installed same-commit previews keep read-only validation and incompatible migrations isolated across branch leases", () =>
    exerciseMigrations("installed"));

  test("finds no lease when the store cannot be reached", async () => {
    const missing = async () => {
      const client = new Client(connection(`${database}_missing`));
      await client.connect();
      return client;
    };
    assert.equal(
      await readPreviewLease({ branch: "feat/synthetic-a", query: createLeaseQuery({ connect: missing }) }),
      undefined,
    );
  });
});
