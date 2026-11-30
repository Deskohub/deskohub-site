import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getUnlimitedPassPrice } from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  catalogCoffeeAmountMinor,
  withPassPurchaseCoffee,
} from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import type {
  UnlimitedAutoRenewalAuthorization,
  UnlimitedAutoRenewalDisclosure,
} from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import { moneyEquals } from "@deskohub/workspace-domain/shared/money/money";
import { Effect } from "effect";
import type { passPurchases } from "../../../db/schema";
import { PaymentSubmitDocuments } from "../../checkout/backend/checkout/payment-submit-documents";

type RenewalPurchase = Pick<
  typeof passPurchases.$inferSelect,
  "autoRenew" | "locale" | "tier" | "unlimitedCoffee" | "validUntil"
>;

/** Whether Unlimited checkout in `locale` offers automatic renewal. */
export const offersUnlimitedAutoRenewal = Effect.fnUntraced(function* (
  locale: Locale
) {
  const documents = yield* (yield* PaymentSubmitDocuments).forLocale(locale);
  return documents.unlimitedAutoRenewalOffered;
});

/** The renewal an auto-renewing purchase discloses at its current terms. */
export const readUnlimitedAutoRenewalDisclosure = Effect.fnUntraced(function* (
  purchase: RenewalPurchase
) {
  if (!purchase.autoRenew) return undefined;
  const documents = yield* (yield* PaymentSubmitDocuments).forLocale(
    purchase.locale
  );
  if (!documents.unlimitedAutoRenewalOffered) return undefined;
  return {
    amount: withPassPurchaseCoffee(
      getUnlimitedPassPrice({ kind: "unlimited", tier: purchase.tier }),
      catalogCoffeeAmountMinor(purchase.unlimitedCoffee)
    ),
    nextRenewalOn: purchase.validUntil,
    termsHash: documents.termsAndConditions.hash,
    termsPath: `${documents.termsAndConditions.path}#section-16`,
  } satisfies UnlimitedAutoRenewalDisclosure;
});

export const matchesUnlimitedAutoRenewalAuthorization = (
  accepted: UnlimitedAutoRenewalAuthorization | undefined,
  disclosed: UnlimitedAutoRenewalDisclosure
) =>
  accepted !== undefined &&
  accepted.termsHash === disclosed.termsHash &&
  accepted.nextRenewalOn === disclosed.nextRenewalOn &&
  moneyEquals(accepted.amount, disclosed.amount);
