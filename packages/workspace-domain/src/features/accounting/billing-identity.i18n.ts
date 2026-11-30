import * as m from "@deskohub/i18n/paraglide/messages";
import { makeBillingIdentitySchemas } from "./billing-identity-schema";

/** Billing identity schemas whose issues carry localized customer-facing text. */
export const {
  companyRegistrationIdSchema,
  vatRegistrationIdSchema,
  invoiceBuyerAddressSchema,
  businessInvoiceBuyerSchema,
  invoiceBuyerSchema,
} = makeBillingIdentitySchemas({
  required: m.reservationBillingFieldRequired(),
  country: m.reservationBillingCountryInvalid(),
  postalCode: m.reservationBillingPostalCodeInvalid(),
});
