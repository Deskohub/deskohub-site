import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { ReferralInvitationLedger } from "@deskohub/workspace-backend/features/referrals/referral-invitation-ledger";
import { Effect, Result } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { PaymentAttemptId } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order";
import type { WorkspacePostgresTestDatabase } from "./workspace-postgres-test-database.test-utils";

const redeemedAt = "2027-03-24T12:00:00Z";
const reservedAt = "2027-03-24T11:50:00Z";
const reservationExpiresAt = "2027-03-24T12:10:00Z";

/**
 * Gives a paid pass order a buyer of its own whose payment used a discount
 * code or a voucher, and their first-booking invitation.
 */
export const redeemPassPromotions = async (
  { pool, layer }: WorkspacePostgresTestDatabase,
  {
    orderId,
    paymentAttemptId,
    promotion,
  }: {
    readonly orderId: OrderId;
    readonly paymentAttemptId: PaymentAttemptId;
    readonly promotion: "discount" | "voucher";
  }
) => {
  const customer = DotyposCustomerIdSchema.make(
    (Math.floor(Math.random() * 900_000_000) + 100_000_000).toString()
  );
  const code = `W${crypto.randomUUID().replaceAll("-", "").slice(0, 15).toUpperCase()}`;
  await pool.query("update orders set dotypos_customer_id = $2 where id = $1", [
    orderId,
    customer,
  ]);
  const insertedId = async (query: string, values: readonly unknown[]) => {
    const { rows } = await pool.query<{ id: string }>(`${query} returning id`, [
      ...values,
    ]);
    const id = rows[0]?.id;
    if (!id) throw new Error("Expected an inserted promotion row");
    return id;
  };
  const applicationIds = [];
  for (const sequence of [0, 1]) {
    applicationIds.push(
      await insertedId(
        `insert into discount_applications (payment_attempt_id, sequence, public_discount_id,
           label, adjustment, product_identity, subtotal_before_value, subtotal_before_exponent,
           subtotal_before_currency, applied_amount_value, applied_amount_exponent,
           applied_amount_currency, subtotal_after_value, subtotal_after_exponent,
           subtotal_after_currency, provenance)
         values ($1, $2, $3, 'Synthetic', '{}', '{}', 100000, 2, 'CZK', 1000, 2, 'CZK',
           99000, 2, 'CZK', '{}')`,
        [paymentAttemptId, sequence, `synthetic-${code}-${sequence}`]
      )
    );
  }
  const promotionId = await insertedId(
    "insert into promotion_codes (kind, code, enabled) values ($1, $2, true)",
    [promotion, code]
  );
  const claimTable =
    promotion === "voucher"
      ? "voucher_redemptions"
      : "discount_code_redemptions";
  const claimedId =
    promotion === "voucher"
      ? await insertedId(
          `insert into vouchers (promotion_code_id, issued_amount_value,
             issued_amount_exponent, issued_amount_currency) values ($1, 1000, 2, 'CZK')`,
          [promotionId]
        )
      : await insertedId(
          "insert into discount_codes (promotion_code_id, discount_id, max_uses) values ($1, $2, 1)",
          [
            promotionId,
            await insertedId(
              `insert into discounts (labels, fixed_amount_value, fixed_amount_exponent,
                 fixed_amount_currency) values ('{"en-US":"Synthetic"}', 1000, 2, 'CZK')`,
              []
            ),
          ]
        );
  await pool.query(
    `insert into ${claimTable} (${promotion === "voucher" ? "voucher_id" : "code_id"},
       application_id, payment_attempt_id, dotypos_customer_id, state,
       reservation_expires_at, reserved_at, redeemed_at)
     values ($1, $2, $3, $4, 'redeemed', $5, $6, $7)`,
    [
      claimedId,
      applicationIds[0],
      paymentAttemptId,
      customer,
      reservationExpiresAt,
      reservedAt,
      redeemedAt,
    ]
  );
  await pool.query(
    `insert into referral_invitation_claims (invited_dotypos_customer_id, application_id,
       payment_attempt_id, state, reservation_expires_at, reserved_at, redeemed_at)
     values ($1, $2, $3, 'redeemed', $4, $5, $6)`,
    [
      customer,
      applicationIds[1],
      paymentAttemptId,
      reservationExpiresAt,
      reservedAt,
      redeemedAt,
    ]
  );
  return {
    customer,
    /** The payment's code or voucher claim, then its invitation claim. */
    claims: async () => {
      const { rows } = await pool.query<{
        state: string;
        release_reason: string | null;
        released_at: string | null;
      }>(
        `select state, release_reason, released_at from ${claimTable}
           where payment_attempt_id = $1
         union all
         select state, release_reason, released_at from referral_invitation_claims
           where payment_attempt_id = $1`,
        [paymentAttemptId]
      );
      return rows.map(({ state, release_reason, released_at }) => ({
        state,
        releaseReason: release_reason,
        releasedAt: released_at && new Date(released_at).toISOString(),
      }));
    },
    /** Whether the buyer's next order may use the first-booking invitation. */
    canUseInvitation: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { transaction } = yield* WorkspaceDatabase;
          return yield* transaction(
            ReferralInvitationLedger.admitFirstBooking({
              dotyposCustomerId: customer,
              orderId: orderIdSchema.make(crypto.randomUUID()),
              admitsInvitation: true,
            })
          );
        }).pipe(
          Effect.provide(layer),
          Effect.result,
          Effect.map(Result.isSuccess)
        )
      ),
  };
};
