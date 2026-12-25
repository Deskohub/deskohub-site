import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import {
  linkMigrationsBefore,
  withScratchDatabase,
  workspaceMigrationsFolder,
} from "../migration-scratch-database.test-utils";

const migration = "20261225111231_marvelous_thing";
const testDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;

const migrateTo = (pool: Pool, migrationsFolder: string) =>
  migrate(drizzle({ client: pool }), { migrationsFolder });

/** Stores a notification as the application does, naming only its own column. */
const insertEvent = (pool: Pool, provider: "nexi" | "mock", eventId: string) =>
  pool.query(
    `insert into webhook_events
       (id, provider, provider_event_id, received_at, state)
     values (uuid_generate_v7()::text, $1, $2, '2027-03-01T08:00:00Z', 'received')
     on conflict (provider, provider_event_id) do nothing
     returning id, provider, provider_event_id`,
    [provider, eventId]
  );

const readEvents = async (pool: Pool) =>
  (
    await pool.query(
      "select id, provider, provider_event_id from webhook_events order by id"
    )
  ).rows;

describe.skipIf(!testDatabaseUrl)("old Nexi event ID column removal", () => {
  test("keeps stored events and still stores each new one once", async () => {
    if (!testDatabaseUrl) return;
    const earlier = await linkMigrationsBefore(migration);
    try {
      await withScratchDatabase(
        testDatabaseUrl,
        "webhook_event_id",
        async (pool) => {
          await migrateTo(pool, earlier);
          const nexi = await insertEvent(pool, "nexi", "stored-event");
          const mock = await insertEvent(pool, "mock", "stored-event");
          const stored = [...nexi.rows, ...mock.rows];
          expect(stored).toHaveLength(2);

          await migrateTo(pool, workspaceMigrationsFolder);

          expect(await readEvents(pool)).toEqual(stored);
          const repeated = await insertEvent(pool, "nexi", "stored-event");
          const added = await insertEvent(pool, "nexi", "new-event");
          const addedAgain = await insertEvent(pool, "nexi", "new-event");
          expect(repeated.rows).toEqual([]);
          expect(added.rows).toHaveLength(1);
          expect(addedAgain.rows).toEqual([]);

          const { rows: leftovers } = await pool.query(
            `select column_name as name from information_schema.columns
               where table_name = 'webhook_events' and column_name = 'event_id'
             union all
             select tgname from pg_trigger
               where tgrelid = 'webhook_events'::regclass and not tgisinternal
             union all
             select proname from pg_proc
               where proname = 'mirror_nexi_webhook_event_id'`
          );
          expect(leftovers).toEqual([]);
        }
      );
    } finally {
      await rm(earlier, { recursive: true, force: true });
    }
  });
});
