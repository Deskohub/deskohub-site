import { makeBillingIdentitySchemas } from "./billing-identity-schema";

/** The structured codes a billing identity validation issue carries. */
export const billingIdentityIssueCodes = {
  required: "billing-field-required",
  country: "billing-country-invalid",
  postalCode: "billing-postal-code-invalid",
} as const;

/**
 * Billing identity schemas whose issues carry `billingIdentityIssueCodes`
 * instead of localized text, for backends that report their own errors.
 */
export const {
  companyRegistrationIdSchema,
  vatRegistrationIdSchema,
  invoiceBuyerAddressSchema,
  businessInvoiceBuyerSchema,
  invoiceBuyerSchema,
} = makeBillingIdentitySchemas(billingIdentityIssueCodes);

export type InvoiceBuyerAddress = typeof invoiceBuyerAddressSchema.Type;
export type InvoiceBuyerAddressInput = typeof invoiceBuyerAddressSchema.Encoded;
