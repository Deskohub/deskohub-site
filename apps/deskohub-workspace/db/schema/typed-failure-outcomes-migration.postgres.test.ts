import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { fixtureReservationAuthorId } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  linkMigrationsBefore,
  withScratchDatabase,
  workspaceMigrationsFolder,
} from "../migration-scratch-database.test-utils";

const migration = "20261226085953_typed_failure_outcomes";
const testDatabaseUrl = process.env.WORKSPACE_TEST_DATABASE_URL;

type StoredReservation = {
  readonly state: string;
  readonly payment?: string;
  readonly code?: string | null;
  readonly fulfillmentCode?: string | null;
  readonly cause?: string | null;
  readonly passDay?: boolean;
};

const holdless = new Set(["draft", "creating_hold"]);

/** Writes a reservation the way a release from before the migration does. */
const insertReservation = async (
  pool: Pool,
  {
    state,
    payment = "not_started",
    code = null,
    fulfillmentCode = null,
    cause = null,
    passDay = false,
  }: StoredReservation
) => {
  const id = crypto.randomUUID();
  const passId = passDay ? await insertPass(pool) : null;
  await pool.query(
    `insert into workspace_reservations
       (id, checkout_attempt_key, dotypos_customer_id, author_account_id,
        dotypos_reservation_id, reservation_state, payment_state,
        fulfillment_state, fulfillment_failed_at, failure_code,
        fulfillment_failure_code, cancellation_cause, pass_id, service_date,
        pass_day_table_id, reservation_details, locale)
     values ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10, $11, $12,
       $13, $14, '{"kind":"cowork","entryTier":"basic","coffee":false}', 'en-US')`,
    [
      id,
      `fixture-attempt-${id}`,
      `fixture-customer-${id}`,
      fixtureReservationAuthorId,
      holdless.has(state) ? null : `fixture-booking-${id}`,
      state,
      payment,
      fulfillmentCode ? "failed" : "not_started",
      code,
      fulfillmentCode,
      cause,
      passId,
      passId && "2027-01-12",
      passId && "fixture-table",
    ]
  );
  return id;
};

const insertPass = async (pool: Pool) => {
  const id = crypto.randomUUID();
  await pool.query(
    `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state)
     values ($1, 'pass-purchase', '1', 'not_started', 'not_started')`,
    [id]
  );
  await pool.query(
    `insert into pass_purchases
       (id, buyer_account_id, holder_account_id, product, tier, status,
        valid_from, valid_until, quote, locale, created_at)
     values ($1, $2, $2, 'unlimited', 'reserved-desk', 'pending_payment',
       '2027-01-12', '2027-02-10', '{}', 'en-US', now())`,
    [id, fixtureReservationAuthorId]
  );
  return id;
};

const insertAttempt = async (pool: Pool, code: string | null) => {
  const id = `attempt-${crypto.randomUUID()}`;
  const reservationId = await insertReservation(pool, { state: "held" });
  await pool.query(
    `insert into payment_attempts
       (id, workspace_reservation_id, provider, provider_order_id, state,
        failure_code, amount_value, amount_exponent, currency)
     values ($1, $2, 'nexi', $3, $4, $5, 29000, 2, 'CZK')`,
    [id, reservationId, `order-${id}`, code ? "expired" : "pending", code]
  );
  return id;
};

const readReservation = async (pool: Pool, id: string) =>
  (
    await pool.query(
      `select hold_outcome, fulfillment_email_failed, cancellation_cause
         from workspace_reservations where id = $1`,
      [id]
    )
  ).rows[0];

const readAttempt = async (pool: Pool, id: string) =>
  (
    await pool.query(
      "select unpaid_outcome from payment_attempts where id = $1",
      [id]
    )
  ).rows[0]?.unpaid_outcome;

const setReservationCode = (pool: Pool, id: string, code: string | null) =>
  pool.query(
    "update workspace_reservations set failure_code = $2 where id = $1",
    [id, code]
  );

const migrateTo = (pool: Pool, migrationsFolder: string) =>
  migrate(drizzle({ client: pool }), { migrationsFolder });

const withDatabaseBefore = async (run: (pool: Pool) => Promise<void>) => {
  if (!testDatabaseUrl) throw new Error("Set WORKSPACE_TEST_DATABASE_URL");
  const earlier = await linkMigrationsBefore(migration);
  try {
    await withScratchDatabase(
      testDatabaseUrl,
      "typed_outcomes",
      async (pool) => {
        await migrateTo(pool, earlier);
        await pool.query("insert into customer_accounts (id) values ($1)", [
          fixtureReservationAuthorId,
        ]);
        await run(pool);
      }
    );
  } finally {
    await rm(earlier, { recursive: true, force: true });
  }
};

const withMigratedDatabase = (run: (pool: Pool) => Promise<void>) =>
  withDatabaseBefore(async (pool) => {
    await migrateTo(pool, workspaceMigrationsFolder);
    await run(pool);
  });

const holdCodes = [
  ["dotypos_create_unconfirmed", "unconfirmed"],
  ["dotypos_create_unconfirmed_replaced", "replaced"],
  ["dotypos_create_unconfirmed_staff", "left_for_staff"],
  ["entry_pack_unavailable", "entry_pack_unavailable"],
  ["team_table_creation_expired", "creation_expired"],
  ["entry_pack_attach_failed_cancel_failed", "cancellation_owed"],
  ["payment_abandoned_after_provider_cutoff", "payment_abandoned"],
  ["payment_outcome_unconfirmed_before_cleanup", "payment_unconfirmed"],
  ["ambiguous_pass_day_hold", "ambiguous"],
  ["rejected_pass_day_hold", "rejected"],
  ["given_away_pass_day", "given_away"],
] as const;

/** Codes that only explain what happened. */
const explanatoryCodes = [
  null,
  "dotypos_cancel_failed",
  "checkout_supersession_cancel_failed",
  "attach_failed_cancel_failed",
  "admin_dotypos_cancel_failed",
  "withdrawal_local_cancel_failed",
  "public_payment_window_expired",
  "payment_unfinished_at_bank_step",
  "payment_money_returned",
  "late_payment_spot_unavailable",
  "nexi_payment_failed",
  "mock_payment_cancelled",
] as const;

const attemptCodes = [
  ["nexi_hpp_request_not_sent", "request_not_sent"],
  ["workspace_e2e_nexi_fallback_eligible", "fallback_eligible"],
  ["payment_unfinished_at_bank_step", "bank_step_unfinished"],
  ["payment_abandoned_after_provider_cutoff", "abandoned"],
  ["public_payment_window_expired", null],
  ["nexi_payment_failed", null],
  ["some_forgotten_code", null],
  [null, null],
] as const;

describe.skipIf(!testDatabaseUrl)("typed failure outcomes migration", () => {
  test("gives stored rows the outcome their code stood for", async () => {
    await withDatabaseBefore(async (pool) => {
      const holds: (readonly [string, string | null])[] = [];
      for (const [code, outcome] of holdCodes)
        holds.push([
          await insertReservation(pool, { state: "held", code }),
          outcome,
        ]);
      for (const code of explanatoryCodes)
        holds.push([
          await insertReservation(pool, { state: "cancellation_failed", code }),
          null,
        ]);
      const attempts: (readonly [string, string | null])[] = [];
      for (const [code, outcome] of attemptCodes)
        attempts.push([await insertAttempt(pool, code), outcome]);
      const emailFailed = await insertReservation(pool, {
        state: "confirmed",
        fulfillmentCode: "fulfillment_email_failed",
      });
      const accessFailed = await insertReservation(pool, {
        state: "confirmed",
        fulfillmentCode: "fulfillment_access_failed",
      });

      await migrateTo(pool, workspaceMigrationsFolder);

      for (const [id, outcome] of holds)
        expect((await readReservation(pool, id)).hold_outcome).toBe(outcome);
      for (const [id, outcome] of attempts)
        expect(await readAttempt(pool, id)).toBe(outcome);
      expect(
        (await readReservation(pool, emailFailed)).fulfillment_email_failed
      ).toBe(true);
      expect(
        (await readReservation(pool, accessFailed)).fulfillment_email_failed
      ).toBe(false);
    });
  });

  test("records staff as the cause of forced cancellations without one", async () => {
    await withDatabaseBefore(async (pool) => {
      const code = "admin_forced_payment_cancellation";
      const state = "cancelled";
      const insert = (reservation: Omit<StoredReservation, "state">) =>
        insertReservation(pool, { state, ...reservation });
      const expected = [
        [await insert({ code }), "operator"],
        // Staff took over a release that had recorded its own cause.
        [await insert({ code, cause: "hold_expired" }), "operator"],
        [await insert({ code, cause: "operator" }), "operator"],
        [
          await insert({ code, cause: "customer_withdrawal" }),
          "customer_withdrawal",
        ],
        [await insert({ code: "dotypos_cancel_failed" }), null],
        [
          await insert({ code: "nexi_payment_failed", cause: "late_payment" }),
          "late_payment",
        ],
      ] as const;

      await migrateTo(pool, workspaceMigrationsFolder);

      for (const [id, cause] of expected)
        expect((await readReservation(pool, id)).cancellation_cause).toBe(
          cause
        );
    });
  });

  test("leaves a hold with an unknown code to the outcome that releases nothing", async () => {
    await withDatabaseBefore(async (pool) => {
      const code = "some_forgotten_code";
      const expected = [
        [{ state: "creating_hold" }, "unconfirmed"],
        [{ state: "creating_hold", passDay: true }, "ambiguous"],
        [{ state: "cancellation_failed" }, "left_for_staff"],
        [{ state: "cancelling", payment: "expired" }, "left_for_staff"],
        [{ state: "held", payment: "pending" }, "payment_unconfirmed"],
        [{ state: "held", payment: "failed" }, null],
        [{ state: "cancelled" }, null],
      ] as const;
      const ids: string[] = [];
      for (const [reservation] of expected)
        ids.push(await insertReservation(pool, { ...reservation, code }));

      await migrateTo(pool, workspaceMigrationsFolder);

      for (const [index, [, outcome]] of expected.entries())
        expect(
          (await readReservation(pool, ids[index] ?? "")).hold_outcome
        ).toBe(outcome);
    });
  });

  test("keeps the outcome right for the release that writes only codes", async () => {
    await withMigratedDatabase(async (pool) => {
      const written = await insertReservation(pool, {
        state: "creating_hold",
        code: "dotypos_create_unconfirmed",
      });
      expect((await readReservation(pool, written)).hold_outcome).toBe(
        "unconfirmed"
      );
      const id = await insertReservation(pool, { state: "creating_hold" });
      for (const [code, outcome] of holdCodes) {
        await setReservationCode(pool, id, code);
        expect((await readReservation(pool, id)).hold_outcome).toBe(outcome);
      }
      for (const code of explanatoryCodes) {
        await setReservationCode(pool, id, "dotypos_create_unconfirmed");
        await setReservationCode(pool, id, code);
        expect((await readReservation(pool, id)).hold_outcome).toBeNull();
      }

      await pool.query(
        `update workspace_reservations set fulfillment_state = 'failed',
           fulfillment_failed_at = now(),
           fulfillment_failure_code = 'fulfillment_email_failed' where id = $1`,
        [id]
      );
      expect((await readReservation(pool, id)).fulfillment_email_failed).toBe(
        true
      );
      await pool.query(
        `update workspace_reservations set fulfillment_state = 'processing',
           fulfillment_failure_code = null where id = $1`,
        [id]
      );
      expect((await readReservation(pool, id)).fulfillment_email_failed).toBe(
        false
      );

      const attempt = await insertAttempt(pool, null);
      for (const [code, outcome] of attemptCodes) {
        if (code === "some_forgotten_code") continue;
        await pool.query(
          `update payment_attempts set failure_code = $2, state = $3 where id = $1`,
          [attempt, code, code ? "expired" : "pending"]
        );
        expect(await readAttempt(pool, attempt)).toBe(outcome);
      }
    });
  });

  test("leaves outcomes alone when a code is renamed", async () => {
    await withMigratedDatabase(async (pool) => {
      const id = await insertReservation(pool, {
        state: "held",
        code: "dotypos_create_unconfirmed_staff",
        fulfillmentCode: "fulfillment_email_failed",
      });
      const attempt = await insertAttempt(
        pool,
        "payment_unfinished_at_bank_step"
      );
      await pool.query(
        `update workspace_reservations
           set failure_code = 'renamed', fulfillment_failure_code = 'renamed'`
      );
      await pool.query("update payment_attempts set failure_code = 'renamed'");
      expect(await readReservation(pool, id)).toMatchObject({
        hold_outcome: "left_for_staff",
        fulfillment_email_failed: true,
      });
      expect(await readAttempt(pool, attempt)).toBe("bank_step_unfinished");
    });
  });

  test("lets a writer that names the outcome choose it", async () => {
    await withMigratedDatabase(async (pool) => {
      const id = await insertReservation(pool, { state: "creating_hold" });
      await pool.query(
        `update workspace_reservations set hold_outcome = 'replaced',
           failure_code = 'renamed' where id = $1`,
        [id]
      );
      expect((await readReservation(pool, id)).hold_outcome).toBe("replaced");
      await pool.query(
        `update workspace_reservations set hold_outcome = null,
           failure_code = 'renamed_again' where id = $1`,
        [id]
      );
      expect((await readReservation(pool, id)).hold_outcome).toBeNull();
    });
  });
});
