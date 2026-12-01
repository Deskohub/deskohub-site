import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { positiveMoneyCodec } from "../../shared/money/money";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { getLegalDocumentVersion } from "../legal/document-version";
import { getLegalDocumentPath } from "../legal/legal-document-path";
import { supportsUnlimitedAutoRenewalTerms } from "../legal/unlimited-auto-renewal-terms";
import { getUnlimitedPassPrice, type UnlimitedPassProduct } from "./pass-offer";
import {
  catalogCoffeeAmountMinor,
  withPassPurchaseCoffee,
} from "./pass-purchase-quote";

export const unlimitedAutoRenewalAuthorizationSchema = Schema.Struct({
  amount: positiveMoneyCodec,
  nextRenewalOn: plainDateStringSchema,
  termsHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export type UnlimitedAutoRenewalAuthorization =
  typeof unlimitedAutoRenewalAuthorizationSchema.Type;

export type UnlimitedAutoRenewalDisclosure =
  UnlimitedAutoRenewalAuthorization & { readonly termsPath: string };

/** Whether checkout in `locale` offers automatic Unlimited renewal. */
export const offersUnlimitedAutoRenewal = (
  locale: Locale,
  unlimitedAutoRenewalEnabled: boolean
) => unlimitedAutoRenewalEnabled && supportsUnlimitedAutoRenewalTerms(locale);

type RenewalPurchase = {
  readonly autoRenew: boolean;
  readonly locale: Locale;
  readonly tier: UnlimitedPassProduct["tier"];
  readonly unlimitedCoffee?: boolean | null;
  readonly validUntil: UnlimitedAutoRenewalDisclosure["nextRenewalOn"];
};

/** The renewal an auto-renewing purchase discloses at the served terms. */
export const getUnlimitedAutoRenewalDisclosure = (
  purchase: RenewalPurchase,
  unlimitedAutoRenewalEnabled: boolean
): UnlimitedAutoRenewalDisclosure | undefined => {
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
};
