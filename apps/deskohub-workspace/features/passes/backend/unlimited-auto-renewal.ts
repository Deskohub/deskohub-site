import "server-only";

import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import type { passPurchases } from "@/db/schema";
import type { Locale } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { supportsUnlimitedAutoRenewalTerms } from "@/features/legal/unlimited-auto-renewal-terms";
import { getUnlimitedPassPrice } from "../pass-offer";
import {
  catalogCoffeeAmountMinor,
  withPassPurchaseCoffee,
} from "../pass-purchase-quote";
import type { UnlimitedAutoRenewalDisclosure } from "../unlimited-auto-renewal";

type RenewalPurchase = Pick<
  typeof passPurchases.$inferSelect,
  "autoRenew" | "locale" | "tier" | "unlimitedCoffee" | "validUntil"
>;

export const offersUnlimitedAutoRenewal = (
  locale: Locale,
  unlimitedAutoRenewalEnabled: boolean
) => unlimitedAutoRenewalEnabled && supportsUnlimitedAutoRenewalTerms(locale);

export function readUnlimitedAutoRenewalDisclosure(
  purchase: RenewalPurchase,
  unlimitedAutoRenewalEnabled: boolean
): UnlimitedAutoRenewalDisclosure | undefined {
  if (
    !purchase.autoRenew ||
    !offersUnlimitedAutoRenewal(purchase.locale, unlimitedAutoRenewalEnabled)
  ) {
    return undefined;
  }

  return {
    amount: withPassPurchaseCoffee(
      getUnlimitedPassPrice({ kind: "unlimited", tier: purchase.tier }),
      catalogCoffeeAmountMinor(purchase.unlimitedCoffee)
    ),
    nextRenewalOn: purchase.validUntil,
    termsHash: getLegalDocumentVersion(
      purchase.locale,
      "terms-and-conditions",
      { unlimitedAutoRenewalEnabled }
    ),
    termsPath: `${getLegalDocumentPath(purchase.locale, "terms-and-conditions")}#section-16`,
  };
}
