import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";

export const getReferralInvitationLabel = (locale: Locale) =>
  m.checkoutSummaryItemReferralInvitationDiscount({}, { locale });

export const getReferralReferrerLabel = (locale: Locale, count: number) =>
  m.checkoutSummaryItemReferralDiscount(
    { count: count.toString() },
    { locale }
  );
