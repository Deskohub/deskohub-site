import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  type DiscountCodeClaimState,
  discountApplications,
  paymentAttempts,
  promotionCodes,
  voucherRedemptions,
  vouchers,
} from "@/db/schema";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { discountIdSchema } from "@/features/discounts/contracts";
import {
  canonicalPromotionCodeSchema,
  promotionCodeIdSchema,
  type VoucherId,
  voucherIdSchema,
} from "@/features/discounts/persistence-contracts";
import { PromotionClaims } from "@/features/discounts/promotion-claims";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { E2EDatabase } from "./database.service";
import {
  discountCodeFixtures,
  discountDefinitionFixtureIds,
  seedDiscountE2EFixtures,
} from "./discount-fixtures";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const codeIds = Object.values(discountCodeFixtures).map(({ id }) => id);
// Vouchers are the fixtures with per-run credit; they have no discount code.
const voucherFixtures = Object.values(discountCodeFixtures).filter(
  (fixture) => "creditPerRun" in fixture
);
const voucherIds: readonly string[] = voucherFixtures.map(({ id }) => id);
const discountCodeIds = codeIds.filter((id) => !voucherIds.includes(id));

describe.skipIf(!testDatabase)(
  "seedDiscountE2EFixtures on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { pool } = testDatabase;
    const seed = () =>
      Effect.runPromise(
        seedDiscountE2EFixtures.pipe(
          Effect.provideService(
            E2EDatabase,
            E2EDatabase.of({ db: testDatabase.db })
          )
        )
      );
    const snapshot = async () => {
      const [codes, promotions, customers, targets, issued] = await Promise.all(
        [
          pool.query(
            "select id, code, enabled, discount_id, max_uses, max_uses_per_customer, promotion_code_id, valid_from is not null as has_valid_from, valid_until is not null as has_valid_until from discount_codes where id = any($1) order by code",
            [discountCodeIds]
          ),
          pool.query(
            "select id, kind, code, enabled from promotion_codes where id = any($1) order by code",
            [codeIds]
          ),
          pool.query(
            "select promotion_code_id, dotypos_customer_id from promotion_code_customers where promotion_code_id = any($1)",
            [codeIds]
          ),
          pool.query(
            "select discount_id, product_target from discount_targets where discount_id = any($1) order by discount_id, product_target::text",
            [discountDefinitionFixtureIds]
          ),
          pool.query(
            "select id, issued_amount_value from vouchers where id = any($1) order by id",
            [voucherIds]
          ),
        ]
      );
      return {
        codes: codes.rows,
        customers: customers.rows,
        issued: issued.rows,
        promotions: promotions.rows,
        targets: targets.rows,
      };
    };

    const otherVoucherId = voucherIdSchema.make(crypto.randomUUID());
    const paymentAttemptIds: PaymentAttemptId[] = [];

    /** A checkout whose payment holds or used `credit` of the voucher. */
    const claimVoucher = async (input: {
      readonly voucherId: VoucherId;
      readonly state: Extract<DiscountCodeClaimState, "reserved" | "redeemed">;
      readonly credit: number;
    }) => {
      const id = crypto.randomUUID();
      const paymentAttemptId = paymentAttemptIdSchema.make(`attempt-${id}`);
      const dotyposCustomerId = DotyposCustomerIdSchema.make(`customer-${id}`);
      const now = Temporal.Now.instant();
      await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = testDatabase;
          const reservation = yield* workspaceFixtures(db).reservation({
            stage: { reservation: "draft", payment: "pending" },
            customer: dotyposCustomerId,
          });
          const checkout = {
            paymentAttemptId,
            workspaceReservationId: reservation.id,
          };
          yield* db.insert(paymentAttempts).values({
            id: paymentAttemptId,
            workspaceReservationId: reservation.id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(`order-${id}`),
            state: "pending",
            amountValue: 50_000 - input.credit,
            amountExponent: 2,
            currency: "CZK",
          });
          const [application] = yield* db
            .insert(discountApplications)
            .values({
              ...checkout,
              sequence: 0,
              publicDiscountId: discountIdSchema.make(`discount-${id}`),
              label: "Voucher",
              adjustment: { kind: "percentage", basisPoints: 1000 },
              productIdentity: { kind: "cowork" },
              subtotalBeforeValue: 50_000,
              subtotalBeforeExponent: 2,
              subtotalBeforeCurrency: "CZK",
              appliedAmountValue: input.credit,
              appliedAmountExponent: 2,
              appliedAmountCurrency: "CZK",
              subtotalAfterValue: 50_000 - input.credit,
              subtotalAfterExponent: 2,
              subtotalAfterCurrency: "CZK",
              provenance: { source: "promotion-code" },
            })
            .returning({ id: discountApplications.id });
          if (!application) throw new Error("No discount application stored.");
          yield* db.insert(voucherRedemptions).values({
            voucherId: input.voucherId,
            applicationId: application.id,
            paymentAttemptId,
            dotyposCustomerId,
            state: input.state,
            reservationExpiresAt: now.add({ hours: 1 }),
            ...(input.state === "redeemed" && { redeemedAt: now }),
          });
        })
      );
      paymentAttemptIds.push(paymentAttemptId);
      return paymentAttemptId;
    };

    const claimStates = async () => {
      const { rows } = await pool.query<{
        payment_attempt_id: string;
        state: string;
      }>(
        "select payment_attempt_id, state from voucher_redemptions where payment_attempt_id = any($1)",
        [paymentAttemptIds]
      );
      return Object.fromEntries(
        rows.map((row) => [row.payment_attempt_id, row.state])
      );
    };

    /** The voucher's credit no claim holds or used, as checkout counts it. */
    const remainingCredit = async (voucherId: VoucherId) => {
      const { rows } = await pool.query<{ remaining: number }>(
        `select (v.issued_amount_value - coalesce(sum(a.applied_amount_value), 0))::integer as remaining
         from vouchers v
         left join voucher_redemptions r on r.voucher_id = v.id and r.state in ('reserved', 'redeemed')
         left join discount_applications a on a.id = r.application_id
         where v.id = $1
         group by v.id`,
        [voucherId]
      );
      return rows[0]?.remaining;
    };

    afterAll(async () => {
      await pool.query(
        "delete from voucher_redemptions where payment_attempt_id = any($1)",
        [paymentAttemptIds]
      );
      await pool.query(
        "delete from discount_applications where payment_attempt_id = any($1)",
        [paymentAttemptIds]
      );
      await pool.query(
        "delete from workspace_reservations where id in (select workspace_reservation_id from payment_attempts where id = any($1))",
        [paymentAttemptIds]
      );
      // Deleting a discount code also deletes its synced promotion code.
      await pool.query("delete from discount_codes where id = any($1)", [
        discountCodeIds,
      ]);
      await pool.query("delete from promotion_codes where id = any($1)", [
        [...voucherIds, otherVoucherId],
      ]);
      await pool.query("delete from discounts where id = any($1)", [
        discountDefinitionFixtureIds,
      ]);
    });

    test("writes every fixture row and restores drift on a rerun", async () => {
      await seed();
      const seeded = await snapshot();

      expect(seeded.codes).toHaveLength(discountCodeIds.length);
      expect(seeded.promotions).toHaveLength(codeIds.length);
      expect(
        seeded.promotions.filter(({ kind }) => kind === "voucher")
      ).toHaveLength(voucherIds.length);
      expect(
        seeded.codes.find(
          ({ id }) => id === discountCodeFixtures.capacityOne.id
        )?.max_uses
      ).toBe(1);
      expect(seeded.customers).toEqual([
        {
          dotypos_customer_id: "workspace-e2e-other-customer",
          promotion_code_id: discountCodeFixtures.customerIneligible.id,
        },
      ]);
      expect(seeded.issued).toEqual(
        voucherFixtures
          .map(({ id, creditPerRun }) => ({
            id,
            issued_amount_value: creditPerRun.value,
          }))
          .sort((left, right) => left.id.localeCompare(right.id))
      );
      expect(seeded.targets.length).toBeGreaterThan(0);

      // Drift that an earlier run or a manual edit can leave behind.
      const [partialDiscountId] = (
        await pool.query<{ discount_id: string }>(
          "select discount_id from discount_codes where id = $1",
          [discountCodeFixtures.partial.id]
        )
      ).rows.map(({ discount_id }) => discount_id);
      await pool.query(
        "insert into discount_targets (discount_id, product_target) values ($1, $2)",
        [partialDiscountId, JSON.stringify({ kind: "meeting-room" })]
      );
      await pool.query(
        "update discount_codes set enabled = false where id = $1",
        [discountCodeFixtures.partial.id]
      );
      await pool.query(
        "update promotion_codes set enabled = false where id = $1",
        [discountCodeFixtures.voucherFull.id]
      );
      await pool.query(
        "insert into promotion_code_customers (promotion_code_id, dotypos_customer_id) values ($1, 'workspace-e2e-stale-customer')",
        [discountCodeFixtures.onePerCustomer.id]
      );

      await seed();
      expect(await snapshot()).toEqual(seeded);
    });

    test("releases credit that earlier runs' unfinished payments still reserve, on the fixture vouchers only", async () => {
      const { voucherFull } = discountCodeFixtures;
      await seed();
      await Effect.runPromise(
        testDatabase.db.insert(promotionCodes).values({
          id: promotionCodeIdSchema.make(otherVoucherId),
          code: canonicalPromotionCodeSchema.make(
            `PG-${otherVoucherId.replaceAll("-", "").toUpperCase()}`
          ),
          kind: "voucher",
          enabled: true,
        })
      );
      await Effect.runPromise(
        testDatabase.db.insert(vouchers).values({
          id: otherVoucherId,
          promotionCodeId: promotionCodeIdSchema.make(otherVoucherId),
          issuedAmountValue: 30_000,
          issuedAmountExponent: 2,
          issuedAmountCurrency: "CZK",
        })
      );
      const credit = voucherFull.creditPerRun.value;
      const leftover = await claimVoucher({
        voucherId: voucherFull.id,
        state: "reserved",
        credit,
      });
      const used = await claimVoucher({
        voucherId: voucherFull.id,
        state: "redeemed",
        credit,
      });
      const other = await claimVoucher({
        voucherId: otherVoucherId,
        state: "reserved",
        credit,
      });

      await seed();

      expect(await claimStates()).toEqual({
        [leftover]: "released",
        [used]: "redeemed",
        [other]: "reserved",
      });
      expect(await remainingCredit(voucherFull.id)).toBe(credit);
      expect(await remainingCredit(otherVoucherId)).toBe(30_000 - credit);

      // The app's own cleanup of the abandoned payment comes later in the run.
      await Effect.runPromise(
        WorkspaceDatabase.make(testDatabase.db).transaction(
          PromotionClaims.release({
            paymentAttemptId: leftover,
            releasedAt: Temporal.Now.instant(),
            releaseReason: "payment_abandoned_after_provider_cutoff",
          })
        )
      );
      expect(await remainingCredit(voucherFull.id)).toBe(credit);
    });
  }
);
