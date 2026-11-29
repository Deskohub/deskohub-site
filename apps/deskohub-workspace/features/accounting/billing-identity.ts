import { makeBillingIdentitySchemas } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";

export { invoiceCountryCodes } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";

import type { DotyposCustomerBillingDetails } from "@deskohub/dotypos";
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
export type InvoiceBuyerAddress = typeof invoiceBuyerAddressSchema.Type;
export type InvoiceBuyerAddressInput = typeof invoiceBuyerAddressSchema.Encoded;
export type InvoiceBuyer = typeof invoiceBuyerSchema.Type;

/**
 * The Dotypos customer billing fields for `buyer`. Every field is set because
 * the billing update clears what it is not given: "" clears a person's
 * company fields and an absent second address line or VAT id.
 */
export const toDotyposCustomerBillingDetails = (
  buyer: InvoiceBuyer
): DotyposCustomerBillingDetails => ({
  addressLine1: buyer.address.line1,
  addressLine2: buyer.address.line2 ?? "",
  city: buyer.address.city,
  zip: buyer.address.postalCode,
  country: buyer.address.country,
  companyName: buyer.kind === "business" ? buyer.legalName : "",
  companyId: buyer.kind === "business" ? buyer.companyId : "",
  vatId: buyer.kind === "business" ? (buyer.vatId ?? "") : "",
});
