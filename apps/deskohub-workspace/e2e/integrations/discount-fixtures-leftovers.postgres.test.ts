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
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { E2EDatabase } from "./database.service";
import {
  discountCodeFixtures,
  seedDiscountE2EFixtures,
} from "./discount-fixtures";

// The fixtures have fixed IDs, which the other seed test uses too.
const testDatabase =
  await createWorkspacePostgresSuiteDatabase("discount_leftovers");

afterAll(async () => {
  await testDatabase?.close();
});

describe.skipIf(!testDatabase)(
  "claims an earlier run left on the discount fixtures",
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
