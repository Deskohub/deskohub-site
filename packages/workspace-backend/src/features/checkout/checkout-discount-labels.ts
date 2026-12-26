import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";

export const checkoutDiscountLabels = {
  voucher: (locale: SupportedLocale) => m.checkoutVoucherLabel({}, { locale }),
  customer: (locale: SupportedLocale) =>
    m.checkoutSummaryItemCustomerDiscount({}, { locale }),
  invitation: (locale: SupportedLocale) =>
    m.checkoutSummaryItemReferralInvitationDiscount({}, { locale }),
  referrer: (locale: SupportedLocale, count: number) =>
    m.checkoutSummaryItemReferralDiscount({ count }, { locale }),
};
