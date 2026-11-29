import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import csCZ from "@deskohub/i18n/messages/reservations/cs-CZ.json";
import deDE from "@deskohub/i18n/messages/reservations/de-DE.json";
import enUS from "@deskohub/i18n/messages/reservations/en-US.json";
import hiIN from "@deskohub/i18n/messages/reservations/hi-IN.json";
import skSK from "@deskohub/i18n/messages/reservations/sk-SK.json";
import ukUA from "@deskohub/i18n/messages/reservations/uk-UA.json";
import viVN from "@deskohub/i18n/messages/reservations/vi-VN.json";

const catalog = {
  "cs-CZ": csCZ,
  "de-DE": deDE,
  "en-US": enUS,
  "hi-IN": hiIN,
  "sk-SK": skSK,
  "uk-UA": ukUA,
  "vi-VN": viVN,
};

export const checkoutDiscountLabels = {
  voucher: (locale: SupportedLocale) => catalog[locale].checkoutVoucherLabel,
  customer: (locale: SupportedLocale) =>
    catalog[locale].checkoutSummaryItemCustomerDiscount,
  invitation: (locale: SupportedLocale) =>
    catalog[locale].checkoutSummaryItemReferralInvitationDiscount,
  referrer: (locale: SupportedLocale, count: number) =>
    catalog[locale].checkoutSummaryItemReferralDiscount.replace(
      "{count}",
      count.toString()
    ),
};
