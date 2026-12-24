import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { equalsAny } from "@deskohub/workspace-backend/db/equals-any";
import {
  safePaymentAttemptSelection,
  safeReservationSelection,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
import {
  reservationStatusCondition,
  reservationStatusLabel,
} from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import { count, desc } from "drizzle-orm";
import { Effect } from "effect";
import { paymentAttempts, workspaceReservations } from "@/db/schema";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await createWorkspacePostgresSuiteDatabase("status_plans");

const bookingCount = 5000;

/**
 * Postgres compiles a query on every call once its estimated cost passes
 * `jit_above_cost`, 100,000 by default, which takes seconds for these. This is
 * low enough to catch one subquery priced per booking, and about ten times
 * what the queries cost. The estimate depends on the query and the table
 * sizes, not on how fast or busy the machine is.
 */
const costLimit = 20_000;

/** Reading the ended bookings once per payment on this page costs about 7,000. */
const paymentsCostLimit = 1_000;

describe.skipIf(!testDatabase)(
  "cost of the reservation status queries on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db, pool } = testDatabase;

    beforeAll(async () => {
      await pool.query(
        `insert into workspace_reservations
          (id, checkout_attempt_key, dotypos_customer_id, author_account_id,
           dotypos_reservation_id, reservation_state, payment_state,
           fulfillment_state, reservation_details, locale, paid_at, fulfilled_at,
           reservation_cancelled_at)
        select 'booking-' || n, 'booking-' || n, 'synthetic-customer', $1,
          'booking-' || n,
          case when n % 2 = 0 then 'cancelled' else 'confirmed' end, 'paid', 'fulfilled',
          '{"kind":"cowork","entryTier":"open-space","coffee":false}', 'en-US',
          now(), now(), case when n % 2 = 0 then now() end
        from generate_series(1, $2::int) as n`,
        [fixtureReservationAuthorId, bookingCount]
      );
      await pool.query(
        `insert into payment_attempts
          (id, workspace_reservation_id, provider, provider_order_id, state,
           amount_value, amount_exponent, currency)
        select 'attempt-' || id, id, 'nexi', id, 'paid', 12000, 2, 'CZK'
        from workspace_reservations`
      );
      const accountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      await pool.query(
        `insert into contract_withdrawals
          (contract_kind, contract_id, customer_account_id, locale,
           contract_label, submitted_at, period_ends_at, paid_amount_value,
           refund_amount_value, amount_exponent, currency)
        select 'reservation', id, $1, 'en-US', 'Synthetic booking', now(),
          now() + interval '1 day', 12000, 12000, 2, 'CZK'
        from workspace_reservations`,
        [accountId]
      );
      await pool.query(
        `insert into reservation_access_grants
          (workspace_reservation_id, device_id, state, reservation_starts_at,
           access_starts_at, access_ends_at, failed_at, failure_code)
        select id, 'synthetic-door', 'failed', now(), now(),
          now() + interval '1 day', now(), 'synthetic_failure'
        from workspace_reservations`
      );
      await pool.query("analyze");
    }, 60_000);

    afterAll(() => testDatabase.close());

    const estimatedCost = async (query: {
      readonly toSQL: () => {
        readonly sql: string;
        readonly params: unknown[];
      };
    }) => {
      const { params, sql } = query.toSQL();
      const { rows } = await pool.query(`explain (format json) ${sql}`, params);
      return Number(rows[0]["QUERY PLAN"][0].Plan["Total Cost"]);
    };

    test.each([
      undefined,
      "in_progress",
      "complete",
      "cancelled",
      "needs_attention",
      "needs_refund",
    ] as const)(
      "stays far below the cost Postgres compiles at, by filter: %s",
      async (status) => {
        const where = status && reservationStatusCondition(status);
        const list = db
          .select(safeReservationSelection)
          .from(workspaceReservations)
          .where(where)
          .orderBy(desc(reservationStatusLabel));
        const total = db
          .select({ value: count() })
          .from(workspaceReservations)
          .where(where);
        expect(await estimatedCost(list)).toBeLessThan(costLimit);
        expect(await estimatedCost(total)).toBeLessThan(costLimit);
      }
    );

    test("reads a page's payments without reading every booking per payment", async () => {
      const page = await Effect.runPromise(
        db
          .select({ id: workspaceReservations.id })
          .from(workspaceReservations)
          .limit(25)
      );
      const payments = db
        .select(safePaymentAttemptSelection)
        .from(paymentAttempts)
        .where(
          equalsAny(
            paymentAttempts.workspaceReservationId,
            page.map(({ id }) => id)
          )
        );
      expect(await estimatedCost(payments)).toBeLessThan(paymentsCostLimit);
    });
  }
);
