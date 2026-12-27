import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  CanonicalPromotionCode,
  DiscountId,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import { eq } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import {
  discountApplications,
  discountCodeRedemptions,
  discountCodes,
  promotionCodes,
  referralInvitationClaims,
  voucherRedemptions,
  vouchers,
} from "../../../../db/schema";

/**
 * The codes a payment attempt was priced with, read from the claims its
 * admission recorded, whatever state those claims are in now: the entered
 * discount code or voucher, and the referral code of an invitation.
 */
type AttemptPromotionCodes = {
  readonly enteredCode?: {
    readonly code: CanonicalPromotionCode;
    readonly discountId: DiscountId;
  };
  readonly referralCode?: CanonicalPromotionCode;
};

export interface IAttemptPromotionCodes {
  readonly find: (
    paymentAttemptId: PaymentAttemptId
  ) => Effect.Effect<AttemptPromotionCodes, EffectDrizzleQueryError>;
}

export class AttemptPromotionCodesRepository extends Context.Service<
  AttemptPromotionCodesRepository,
  IAttemptPromotionCodes
>()("@deskohub-workspace/checkout/AttemptPromotionCodesRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;

      const findDiscountCode = (paymentAttemptId: PaymentAttemptId) =>
        db
          .select({
            code: promotionCodes.code,
            discountId: discountApplications.publicDiscountId,
          })
          .from(discountCodeRedemptions)
          .innerJoin(
            discountApplications,
            eq(discountApplications.id, discountCodeRedemptions.applicationId)
          )
          .innerJoin(
            discountCodes,
            eq(discountCodes.id, discountCodeRedemptions.codeId)
          )
          .innerJoin(
            promotionCodes,
            eq(promotionCodes.id, discountCodes.promotionCodeId)
          )
          .where(eq(discountCodeRedemptions.paymentAttemptId, paymentAttemptId))
          .limit(1);

      const findVoucherCode = (paymentAttemptId: PaymentAttemptId) =>
        db
          .select({
            code: promotionCodes.code,
            discountId: discountApplications.publicDiscountId,
          })
          .from(voucherRedemptions)
          .innerJoin(
            discountApplications,
            eq(discountApplications.id, voucherRedemptions.applicationId)
          )
          .innerJoin(vouchers, eq(vouchers.id, voucherRedemptions.voucherId))
          .innerJoin(
            promotionCodes,
            eq(promotionCodes.id, vouchers.promotionCodeId)
          )
          .where(eq(voucherRedemptions.paymentAttemptId, paymentAttemptId))
          .limit(1);

      const findReferralCode = (paymentAttemptId: PaymentAttemptId) =>
        db
          .select({ code: promotionCodes.code })
          .from(referralInvitationClaims)
          .innerJoin(
            promotionCodes,
            eq(promotionCodes.id, referralInvitationClaims.promotionCodeId)
          )
          .where(
            eq(referralInvitationClaims.paymentAttemptId, paymentAttemptId)
          )
          .limit(1);

      return AttemptPromotionCodesRepository.of({
        find: Effect.fn("AttemptPromotionCodesRepository.find")(
          function* (paymentAttemptId) {
            const [[discountCode], [voucherCode], [referral]] =
              yield* Effect.all([
                findDiscountCode(paymentAttemptId),
                findVoucherCode(paymentAttemptId),
                findReferralCode(paymentAttemptId),
              ]);
            const enteredCode = discountCode ?? voucherCode;
            return {
              ...(enteredCode !== undefined && { enteredCode }),
              ...(referral !== undefined && { referralCode: referral.code }),
            };
          }
        ),
      });
    })
  );
}
