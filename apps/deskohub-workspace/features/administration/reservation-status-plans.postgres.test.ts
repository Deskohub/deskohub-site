import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { safeReservationSelection } from "@deskohub/workspace-backend/features/administration/administration-read-core";
import {
  reservationStatusCondition,
  reservationStatusLabel,
} from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import { count, desc } from "drizzle-orm";
import { workspaceReservations } from "@/db/schema";
import { fixtureReservationAuthorId } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase = await createWorkspacePostgresSuiteDatabase("status_plans");

const bookingCount = 5000;

/**
 * From this estimated cost on, Postgres compiles a query on every call, its
 * default `jit_above_cost`. The estimate depends on the query's shape and the
 * table sizes alone, not on how fast or busy the machine is.
 */
const compilationCost = 100_000;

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
           fulfillment_state, reservation_details, locale, paid_at, fulfilled_at)
        select n, n, 'customer-' || n % 500, $1, 'booking-' || n, 'confirmed',
          'paid', 'fulfilled',
          '{"kind":"cowork","entryTier":"open-space","coffee":false}', 'en-US',
          now(), now()
        from (select 'booking-' || generate_series(1, $2::int) as n) as numbers`,
        [fixtureReservationAuthorId, bookingCount]
      );
      await pool.query(
        `insert into payment_attempts
          (id, workspace_reservation_id, provider, provider_order_id, state,
           amount_value, amount_exponent, currency)
        select 'attempt-' || id, id, 'nexi', id, 'paid', 12000, 2, 'CZK'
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
      "Postgres need not compile the list and count of filter: %s",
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
        expect(await estimatedCost(list)).toBeLessThan(compilationCost);
        expect(await estimatedCost(total)).toBeLessThan(compilationCost);
      }
    );
  }
);
