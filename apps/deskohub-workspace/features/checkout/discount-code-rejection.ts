import {
  type DiscountCodeRejection,
  discountCodeRejectionSchema,
} from "@deskohub/workspace-domain/features/checkout/discount-code-rejection";

export type { DiscountCodeRejection } from "@deskohub/workspace-domain/features/checkout/discount-code-rejection";

import { Match, Schema } from "effect";
import { type Locale, m } from "@/features/i18n";

/** Reads the Pay-page search value; anything unknown shows no error. */
export const parseDiscountCodeRejection = (
  value: string | undefined
): DiscountCodeRejection | undefined =>
  Schema.is(discountCodeRejectionSchema)(value) ? value : undefined;

export const getDiscountCodeRejectionMessage = (
  rejection: DiscountCodeRejection,
  locale: Locale
) =>
  Match.value(rejection).pipe(
    Match.when("unavailable", () =>
      m.checkoutDiscountCodeUnavailable({}, { locale })
    ),
    Match.when("not-checked", () =>
      m.checkoutDiscountCodeNotChecked({}, { locale })
    ),
    Match.when("payment-in-progress", () =>
      m.checkoutDiscountCodePaymentInProgress({}, { locale })
    ),
    Match.when("referral-already-attributed", () =>
      m.checkoutReferralCodeAlreadyAttributed({}, { locale })
    ),
    Match.when("referral-ineligible", () =>
      m.checkoutReferralCodeIneligible({}, { locale })
    ),
    Match.when("automated-request", () =>
      m.automatedRequestRejected({}, { locale })
    ),
    Match.exhaustive
  );
