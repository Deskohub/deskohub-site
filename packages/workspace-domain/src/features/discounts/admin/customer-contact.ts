import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";

/** A customer's email and phone on one line, or a note that Dotypos holds neither. */
export const formatDiscountAdminCustomerContact = (
  customer: { readonly email: string | null; readonly phone: string | null },
  locale: Locale
) =>
  [customer.email, customer.phone].filter(Boolean).join(" · ") ||
  m.discountsCustomerNoContactDetails({}, { locale });
