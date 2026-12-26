import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, type Pool } from "pg";
import { fixtureReservationAuthorId } from "@/shared/testing/workspace-fixtures.test-utils";
import { holdPostgresTransaction } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  linkMigrationsBefore,
  withScratchDatabase,
  workspaceMigrationsFolder,
} from "../migration-scratch-database.test-utils";

const MIGRATION_DIR = "20261224170327_reservation_access_pins";
const COMBINED_MIGRATION_DIR = "20261224094619_approved_database_changes";
const testDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;
const accessCode = "246813579";

/**
 * Runs against a database in the state production is in before the migration,
 * or before `first`, an earlier one still pending with it.
 */
const beforeMigration = async (
  run: (pool: Pool, migrateRemaining: () => Promise<void>) => Promise<void>,
  first = MIGRATION_DIR
) => {
  assert(testDatabaseUrl);
  const earlier = await linkMigrationsBefore(first);
  try {
    await withScratchDatabase(testDatabaseUrl, "access_pins", async (pool) => {
      await migrate(drizzle({ client: pool }), { migrationsFolder: earlier });
      await pool.query("insert into customer_accounts (id) values ($1)", [
        fixtureReservationAuthorId,
      ]);
      await run(pool, () =>
        migrate(drizzle({ client: pool }), {
          migrationsFolder: workspaceMigrationsFolder,
        })
      );
    });
  } finally {
    await rm(earlier, { recursive: true, force: true });
  }
};

type GrantRow = {
  readonly state: string;
  readonly reservation_starts_at?: string;
  readonly access_starts_at?: string;
  readonly access_ends_at?: string;
  readonly provider_credential_id?: string;
  readonly access_code?: string;
  readonly access_name?: string;
  readonly provisioning_started_at?: string;
  readonly issued_at?: string;
  readonly failed_at?: string;
  readonly failure_code?: string;
  readonly updated_at?: string;
};

/** Inserts a booking's grant as earlier releases do, naming both starts. */
const insertGrant = async (pool: Pool, id: string, grant: GrantRow) => {
  await pool.query(
    `insert into workspace_reservations
       (id, checkout_attempt_key, dotypos_customer_id, author_account_id,
        dotypos_reservation_id, reservation_state, payment_state,
        fulfillment_state, reservation_details, locale, paid_at, fulfilled_at)
     values ($1, $1, 'synthetic-customer', $2, $1, 'confirmed', 'paid',
       'fulfilled', '{"kind":"cowork","entryTier":"open-space","coffee":false}',
       'en-US', now(), now())`,
    [id, fixtureReservationAuthorId]
  );
  const row = {
    id: `grant-${id}`,
    workspace_reservation_id: id,
    device_id: "synthetic-lock",
    access_name: `Deskohub grant-${id}`,
    reservation_starts_at: "2099-07-01T08:10:00Z",
    access_starts_at: "2099-07-01T08:10:00Z",
    access_ends_at: "2099-07-01T15:50:00Z",
    ...grant,
  };
  const columns = Object.keys(row);
  await pool.query(
    `insert into reservation_access_grants (${columns.join(", ")})
     values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(row)
  );
};

const issued = {
  provider_credential_id: "synthetic-credential",
  provisioning_started_at: "2099-06-01T09:59:59Z",
  issued_at: "2099-06-01T10:00:00Z",
};

const utc = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as ${column}`;

const readPins = async (pool: Pool, id: string) =>
  (
    await pool.query(
      `select access_name, provider_credential_id, ${utc("valid_from")},
         ${utc("valid_until")}, ${utc("retired_at")}, retirement_reason
       from reservation_access_pins where grant_id = $1
       order by issued_at, id`,
      [`grant-${id}`]
    )
  ).rows;

const readStarts = async (pool: Pool, id: string) =>
  (
    await pool.query(
      `select ${utc("reservation_starts_at")}, ${utc("access_starts_at")}
       from reservation_access_grants where id = $1`,
      [`grant-${id}`]
    )
  ).rows[0];

const pin = {
  provider_credential_id: "synthetic-credential",
  valid_from: "2099-07-01 08:00",
  valid_until: "2099-07-01 16:00",
  retired_at: null,
  retirement_reason: null,
};

describe.skipIf(!testDatabaseUrl)("reservation access PINs migration", () => {
  test("records the PIN each booking holds or held last", async () => {
    await beforeMigration(async (pool, migrateRemaining) => {
      const retired = {
        ...issued,
        failed_at: "2099-06-02T12:00:00Z",
        updated_at: "2099-06-03T12:00:00Z",
      };
      const grants = {
        current: { state: "issued", access_code: accessCode, ...issued },
        "whole-hours": {
          state: "issued",
          access_code: accessCode,
          ...issued,
          reservation_starts_at: "2099-07-01T08:00:00Z",
          access_starts_at: "2099-07-01T08:00:00Z",
          access_ends_at: "2099-07-01T16:00:00Z",
        },
        // Booked at 08:10, issued at 11:20.
        "issued-late": {
          state: "issued",
          access_code: accessCode,
          ...issued,
          provisioning_started_at: "2099-07-01T11:19:58Z",
          issued_at: "2099-07-01T11:20:00Z",
        },
        // The lock answered after a full hour had passed.
        "issued-across-hours": {
          state: "issued",
          access_code: accessCode,
          ...issued,
          provisioning_started_at: "2099-07-01T10:59:59Z",
          issued_at: "2099-07-01T11:00:01Z",
        },
        "cancelled-here": {
          state: "expired",
          ...issued,
          updated_at: "2099-06-03T12:00:00Z",
        },
        "cancelled-in-dotypos": {
          state: "uncertain",
          ...retired,
          failure_code: "dotypos_reservation_cancelled",
        },
        "moved-then-cancelled": {
          state: "expired",
          ...retired,
          failure_code: "reservation-ended",
        },
        "other-lock": {
          state: "uncertain",
          ...retired,
          failure_code: "reservation_access_device_changed",
        },
        "early-release": {
          state: "issued",
          access_code: accessCode,
          ...issued,
          reservation_starts_at: "2099-07-01T08:10:00Z",
          access_starts_at: "2099-07-01T07:10:00Z",
        },
        pending: { state: "pending" },
        "no-answer": {
          state: "uncertain",
          provisioning_started_at: issued.provisioning_started_at,
          failed_at: retired.failed_at,
          failure_code: "provider_outcome_ambiguous",
        },
        "removed-by-staff": {
          state: "failed",
          failed_at: retired.failed_at,
          failure_code: "provider_credential_removed",
        },
      } satisfies Record<string, GrantRow>;
      for (const [id, grant] of Object.entries(grants)) {
        await insertGrant(pool, id, grant);
      }
      await insertGrant(pool, "unnamed", {
        state: "issued",
        access_code: accessCode,
        ...issued,
      });
      await pool.query(
        "update reservation_access_grants set access_name = null where id = 'grant-unnamed'"
      );

      await migrateRemaining();

      const named = (id: string) => ({
        ...pin,
        access_name: `Deskohub grant-${id}`,
      });
      const expected = {
        current: [named("current")],
        "whole-hours": [named("whole-hours")],
        "issued-late": [
          { ...named("issued-late"), valid_from: "2099-07-01 11:00" },
        ],
        "issued-across-hours": [
          { ...named("issued-across-hours"), valid_from: "2099-07-01 10:00" },
        ],
        unnamed: [{ ...pin, access_name: "Deskohub unnamed" }],
        "cancelled-here": [
          {
            ...named("cancelled-here"),
            retired_at: "2099-06-03 12:00",
            retirement_reason: "booking_cancelled",
          },
        ],
        "cancelled-in-dotypos": [
          {
            ...named("cancelled-in-dotypos"),
            retired_at: "2099-06-02 12:00",
            retirement_reason: "booking_cancelled",
          },
        ],
        "moved-then-cancelled": [
          {
            ...named("moved-then-cancelled"),
            retired_at: "2099-06-02 12:00",
            retirement_reason: "booking_moved",
          },
        ],
        "other-lock": [
          {
            ...named("other-lock"),
            retired_at: "2099-06-02 12:00",
            retirement_reason: "lock_changed",
          },
        ],
        // The lock was programmed with the hours of that release's start.
        "early-release": [
          { ...named("early-release"), valid_from: "2099-07-01 07:00" },
        ],
        pending: [],
        "no-answer": [],
        "removed-by-staff": [],
      } satisfies Record<string, readonly object[]>;
      const actual: Record<string, readonly object[]> = {};
      for (const id of Object.keys(expected)) {
        actual[id] = await readPins(pool, id);
      }
      expect(actual).toEqual(expected);
      expect(await readStarts(pool, "early-release")).toEqual({
        reservation_starts_at: "2099-07-01 08:10",
        access_starts_at: "2099-07-01 08:10",
      });
      // Compared inside the assertion so a failure never prints a PIN.
      const { rows } = await pool.query(
        "select * from reservation_access_pins"
      );
      expect(JSON.stringify(rows).includes(accessCode)).toBe(false);
    });
  }, 60_000);

  test("records what an earlier release does to a PIN afterwards", async () => {
    await beforeMigration(async (pool, migrateRemaining) => {
      await insertGrant(pool, "moved", {
        state: "issued",
        access_code: accessCode,
        ...issued,
      });
      await migrateRemaining();
      const grant = "where workspace_reservation_id = 'moved'";

      // The statements that release runs when a booking moves by a day.
      await pool.query(
        `insert into reservation_access_grants
           (id, workspace_reservation_id, device_id, state, access_name,
            reservation_starts_at, access_starts_at, access_ends_at)
         values ('unused', 'moved', 'synthetic-lock', 'pending', 'unused',
           '2099-07-02T08:10:00Z', '2099-07-02T08:10:00Z', '2099-07-02T15:50:00Z')
         on conflict (workspace_reservation_id) do update
         set state = 'pending', provider_credential_id = null, access_code = null,
           reservation_starts_at = '2099-07-02T08:10:00Z',
           access_starts_at = '2099-07-02T08:10:00Z',
           access_ends_at = '2099-07-02T15:50:00Z',
           provisioning_started_at = null, issued_at = null`
      );
      await pool.query(
        `update reservation_access_grants
         set state = 'provisioning', provisioning_started_at = '2099-06-05T10:00:00Z' ${grant}`
      );
      await pool.query(
        `update reservation_access_grants
         set state = 'issued', provider_credential_id = 'synthetic-second',
           access_code = $1, issued_at = '2099-06-05T10:00:01Z' ${grant}`,
        [accessCode]
      );
      const first = {
        ...pin,
        access_name: "Deskohub grant-moved",
        retired_at: expect.any(String),
        retirement_reason: "booking_moved",
      };
      const second = {
        ...first,
        provider_credential_id: "synthetic-second",
        valid_from: "2099-07-02 08:00",
        valid_until: "2099-07-02 16:00",
      };
      expect(await readPins(pool, "moved")).toEqual([
        first,
        { ...second, retired_at: null, retirement_reason: null },
      ]);

      // Then the same release cancels it.
      await pool.query(
        `update reservation_access_grants
         set state = 'expired', access_code = null ${grant}`
      );
      expect(await readPins(pool, "moved")).toEqual([
        first,
        { ...second, retirement_reason: "booking_cancelled" },
      ]);
    });
  }, 60_000);

  test("keeps the start earlier releases read when this one writes only its own", async () => {
    await beforeMigration(async (pool, migrateRemaining) => {
      await insertGrant(pool, "kept", { state: "pending" });
      await insertGrant(pool, "replaced", { state: "pending" });
      await migrateRemaining();

      await pool.query(
        `update reservation_access_grants
         set access_starts_at = '2099-07-01T09:10:00Z' where id = 'grant-kept'`
      );
      await pool.query(
        "delete from reservation_access_grants where id = 'grant-replaced'"
      );
      await pool.query(
        `insert into reservation_access_grants
           (id, workspace_reservation_id, device_id, state, access_starts_at, access_ends_at)
         values ('grant-replaced', 'replaced', 'synthetic-lock', 'pending',
           '2099-07-01T09:10:00Z', '2099-07-01T15:50:00Z')`
      );

      for (const id of ["kept", "replaced"]) {
        expect(await readStarts(pool, id)).toEqual({
          reservation_starts_at: "2099-07-01 09:10",
          access_starts_at: "2099-07-01 09:10",
        });
      }
    });
  }, 60_000);

  test("waits for a door code in progress without blocking the running release", async () => {
    await beforeMigration(async (pool, migrateRemaining) => {
      await insertGrant(pool, "busy", { state: "pending" });
      await insertGrant(pool, "other", { state: "pending" });
      const {
        rows: [{ database }],
      } = await pool.query("select current_database() as database");
      const inProgress = await holdPostgresTransaction(
        pool,
        "select id from reservation_access_grants where id = 'grant-busy' for update",
        []
      );
      let finished = false;
      const migration = migrateRemaining().finally(() => {
        finished = true;
      });
      try {
        await Bun.sleep(500);
        expect(finished).toBe(false);
        // Another request still works while the migration retries. The pool's
        // two connections are taken, so this one is its own.
        assert(testDatabaseUrl);
        const url = new URL(testDatabaseUrl);
        url.pathname = `/${database}`;
        const request = new Client({
          connectionString: url.toString(),
          statement_timeout: 2000,
        });
        await request.connect();
        try {
          const changed = await request.query(
            "update reservation_access_grants set updated_at = now() where id = 'grant-other'"
          );
          expect(changed.rowCount).toBe(1);
          const read = await request.query(
            "select id from workspace_reservations where id = 'busy'"
          );
          expect(read.rowCount).toBe(1);
        } finally {
          await request.end();
        }
      } finally {
        await inProgress.commit();
        await migration;
      }
      const { rows } = await pool.query(
        "select to_regclass('reservation_access_pins') is not null as created"
      );
      expect(rows).toEqual([{ created: true }]);
    });
  }, 60_000);

  test("fails at once instead of waiting while an earlier migration's locks are held", async () => {
    await beforeMigration(async (pool, migrateTogether) => {
      await insertGrant(pool, "busy", { state: "pending" });
      // A request claiming a door code: it holds the code's row, then needs
      // its booking, which the earlier migration has locked by then.
      const claim = await holdPostgresTransaction(
        pool,
        "select id from reservation_access_grants where id = 'grant-busy' for update",
        []
      );
      const outcome = await Promise.race([
        migrateTogether().then(
          () => "applied",
          (error) => String(error.cause?.message)
        ),
        Bun.sleep(10_000).then(() => "still waiting"),
      ]);
      const booking = await pool.query(
        "select id from workspace_reservations where id = 'busy' for share nowait"
      );
      await claim.commit();
      expect(outcome).toContain("reservation_access_grants is busy");
      expect(booking.rowCount).toBe(1);

      // Neither migration is left half done, and repeating them works.
      const applied = async () =>
        (
          await pool.query(
            "select name from drizzle.__drizzle_migrations where name in ($1, $2) order by name",
            [COMBINED_MIGRATION_DIR, MIGRATION_DIR]
          )
        ).rows.map(({ name }) => name);
      expect(await applied()).toEqual([]);
      await migrateTogether();
      expect(await applied()).toEqual([COMBINED_MIGRATION_DIR, MIGRATION_DIR]);
    }, COMBINED_MIGRATION_DIR);
  }, 60_000);
});
