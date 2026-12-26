import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { Effect } from "effect";
import type { PoolClient } from "pg";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  holdDatabaseConnection,
  withHeldTransaction,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

const customerId = DotyposCustomerIdSchema.make("synthetic-claim-customer");

/** Seeds three synthetic checkouts, one discount code and one voucher. */
const seedClaimTargets = async (client: PoolClient) => {
  await Effect.runPromise(
    withHeldTransaction(client, (db) =>
      workspaceFixtures(db).reservations(
        [1, 2, 3].map((n) => ({
          stage: { reservation: "cancelled", payment: "expired" },
          customer: customerId,
          overrides: {
            id: workspaceReservationIdSchema.make(`claim-reservation-${n}`),
          },
        }))
      )
    )
  );
  await client.query(
    `insert into payment_attempts (id, workspace_reservation_id, provider, provider_order_id, state, failure_code, refund_state, amount_value, amount_exponent, currency)
     select 'claim-attempt-' || n, 'claim-reservation-' || n, 'nexi', 'claim-order-' || n, 'expired', 'payment_abandoned_after_provider_cutoff', 'not_required', 29000, 2, 'CZK'
       from generate_series(1, 3) n`
  );
  await client.query(
    `insert into discount_applications (id, payment_attempt_id, workspace_reservation_id, sequence, public_discount_id, label, adjustment, product_identity, subtotal_before_value, subtotal_before_exponent, subtotal_before_currency, applied_amount_value, applied_amount_exponent, applied_amount_currency, subtotal_after_value, subtotal_after_exponent, subtotal_after_currency, provenance)
     select 'claim-application-' || n, 'claim-attempt-' || n, 'claim-reservation-' || n, 0, 'synthetic-discount', 'Synthetic', '{}', '{}', 29000, 2, 'CZK', 1000, 2, 'CZK', 28000, 2, 'CZK', '{}'
       from generate_series(1, 3) n`
  );
  await client.query(
    `insert into discounts (id, labels, percentage_basis_points)
     values ('claim-discount', '{}', 1000)`
  );
  await client.query(
    `insert into promotion_codes (id, kind, code, enabled)
     values ('claim-code', 'discount', 'SYNTHETIC_CLAIM_CODE', true)`
  );
  await client.query(
    `insert into discount_codes (id, promotion_code_id, discount_id)
     values ('claim-code', 'claim-code', 'claim-discount')`
  );
  await client.query(
    `insert into promotion_codes (id, kind, code, enabled)
     values ('claim-voucher-promotion', 'voucher', 'SYNTHETIC_CLAIM_VOUCHER', true)`
  );
  await client.query(
    `insert into vouchers (id, promotion_code_id, issued_amount_value, issued_amount_exponent, issued_amount_currency)
     values ('claim-voucher', 'claim-voucher-promotion', 1000, 2, 'CZK')`
  );
};

const reserveClaim = (
  client: PoolClient,
  table: "discount_code_redemptions" | "voucher_redemptions",
  checkout: number
) =>
  client.query(
    `insert into ${table} (id, ${table === "voucher_redemptions" ? "voucher_id" : "code_id"}, application_id, payment_attempt_id, dotypos_customer_id, state, reservation_expires_at)
     values ($1, $2, 'claim-application-' || $3::int, 'claim-attempt-' || $3::int, $4, 'reserved', now() + interval '1 hour')`,
    [
      `${table}-${checkout}`,
      table === "voucher_redemptions" ? "claim-voucher" : "claim-code",
      checkout,
      customerId,
    ]
  );

/** Runs the scenario in a transaction that always rolls back. */
const withClaimTargets = async (
  scenario: (client: PoolClient) => Promise<void>
) => {
  assert(postgresDatabase, "The Workspace test Postgres must be configured");
  const client = await holdDatabaseConnection(postgresDatabase);
  try {
    await client.query("begin");
    await seedClaimTargets(client);
    await scenario(client);
  } finally {
    await client.query("rollback").catch(() => {});
    await client.release();
  }
};

describe.skipIf(!postgresDatabase)("discount claims on Postgres", () => {
  test("lets a customer hold several active claims on an ordinary discount code", async () => {
    await withClaimTargets(async (client) => {
      await reserveClaim(client, "discount_code_redemptions", 1);
      await reserveClaim(client, "discount_code_redemptions", 2);

      const claims = await client.query(
        `select 1 from discount_code_redemptions
          where code_id = 'claim-code' and state = 'reserved'`
      );
      expect(claims.rowCount).toBe(2);
    });
  });

  test("allows one active voucher claim per customer until it is released", async () => {
    await withClaimTargets(async (client) => {
      await reserveClaim(client, "voucher_redemptions", 1);

      await client.query("savepoint second_claim");
      await expect(
        reserveClaim(client, "voucher_redemptions", 2)
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "voucher_redemptions_active_customer_unique_idx",
      });
      await client.query("rollback to savepoint second_claim");

      await client.query(
        `update voucher_redemptions
            set state = 'released', released_at = now(), release_reason = 'expired'
          where id = 'voucher_redemptions-1'`
      );
      await reserveClaim(client, "voucher_redemptions", 2);
    });
  });
});
