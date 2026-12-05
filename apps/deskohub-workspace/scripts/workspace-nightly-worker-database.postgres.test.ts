import { expect, test } from "bun:test";
import { Client } from "pg";
import { createScratchPostgresDatabase } from "../shared/testing/postgres-scratch-database.test-utils";
import {
  fenceNightlyWorkerDatabase,
  openNightlyWorkerDatabase,
} from "./workspace-nightly-worker-database";

const databaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
  "fencing terminates active workers and excludes retired credentials after reopening",
  async () => {
    if (!databaseUrl) throw new Error("Missing disposable Postgres URL");
    const scratch = await createScratchPostgresDatabase(
      databaseUrl,
      "nightly_worker_fence"
    );
    const owner = new Client({ connectionString: scratch.url });
    let workerRole: string | undefined;
    try {
      await owner.connect();
      const { rowCount } = await owner.query(
        "select 1 from pg_roles where rolname = 'workspace_nightly_automation_worker'"
      );
      expect(rowCount).toBe(0);
      await owner.query(
        "create schema auth; create table auth.fixture (id serial primary key)"
      );
      const credentials = await openNightlyWorkerDatabase(
        owner,
        new URL(scratch.url)
      );
      workerRole = credentials.username;
      const worker = new Client({ connectionString: credentials.href });
      try {
        worker.on("error", () => {});
        await worker.connect();
        await worker.query("insert into auth.fixture default values");

        // A terminated session emits an error before closing, as expected.
        const ended = new Promise<void>((resolve) =>
          worker.once("end", resolve)
        );
        await fenceNightlyWorkerDatabase(owner);
        await ended;
        await expect(worker.query("select 1")).rejects.toThrow();
      } finally {
        await worker.end();
      }

      const freshCredentials = await openNightlyWorkerDatabase(
        owner,
        new URL(scratch.url)
      );
      // The service database used by CI requires password authentication.
      if (new URL(databaseUrl).password) {
        const stale = new Client({ connectionString: credentials.href });
        try {
          await expect(stale.connect()).rejects.toThrow();
        } finally {
          await stale.end();
        }
      }

      const next = new Client({ connectionString: freshCredentials.href });
      try {
        await next.connect();
        const fixture = await next.query("select id from auth.fixture");
        expect(fixture.rowCount).toBe(1);
      } finally {
        await next.end();
      }
      await fenceNightlyWorkerDatabase(owner);
    } finally {
      await owner.end();
      await scratch.drop();
      if (workerRole) {
        const admin = new Client({ connectionString: databaseUrl });
        try {
          await admin.connect();
          await admin.query("drop role workspace_nightly_automation_worker");
        } finally {
          await admin.end();
        }
      }
    }
  }
);
