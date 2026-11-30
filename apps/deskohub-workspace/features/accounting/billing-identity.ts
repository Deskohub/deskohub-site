import { makeBillingIdentitySchemas } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";

export { invoiceCountryCodes } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";

import { m } from "@/features/i18n";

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

export type {
  InvoiceBuyerAddress,
  InvoiceBuyerAddressInput,
} from "@deskohub/workspace-domain/features/accounting/billing-identity";
