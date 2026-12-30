import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import {
  type Money,
  moneyWithValue,
  positiveMoneyCodec,
} from "../../shared/money/money";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { supportsUnlimitedAutoRenewalTerms } from "../legal/unlimited-auto-renewal-terms";
import { unlimitedPassDays } from "./pass-offer";

/** Indicative monthly cost over a 365-day year. Never used for billing. */
export const averageMonthlyRenewalPrice = (amount: Money) =>
  moneyWithValue(
    Math.round((amount.value * 365) / (12 * unlimitedPassDays)),
    amount
  );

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
