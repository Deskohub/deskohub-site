import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { customerProfileSchemas } from "@deskohub/workspace-customer-api";
import { defaultPhoneRegion } from "@deskohub/workspace-domain/features/i18n/phone-region";

/** The profile save a visitor in `locale` submits. */
export const updateCustomerProfileSchema = (locale: Locale) =>
  customerProfileSchemas(defaultPhoneRegion(locale)).save;
