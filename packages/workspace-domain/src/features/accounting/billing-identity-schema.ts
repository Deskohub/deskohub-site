import { getCodes } from "country-list";
import { Schema } from "effect";
import validator from "validator";

export const invoiceCountryCodes = getCodes().sort();
const invoiceCountryCodeSet = new Set(invoiceCountryCodes);
const postalCodeLocaleSet = new Set<string>(validator.isPostalCodeLocales);
const isPostalCodeLocale = (
  country: string
): country is Parameters<typeof validator.isPostalCode>[1] =>
  postalCodeLocaleSet.has(country);

export const makeBillingIdentitySchemas = (
  messages = {
    required: "A billing field is required.",
    country: "The billing country is invalid.",
    postalCode: "The billing postal code is invalid.",
  }
) => {
  const billingTextSchema = (maximumLength: number) =>
    Schema.Trim.check(
      Schema.isNonEmpty({ message: messages.required }),
      Schema.isMaxLength(maximumLength)
    );

  const companyRegistrationIdSchema = billingTextSchema(255)
    .pipe(Schema.brand("CompanyRegistrationId"))
    .annotate({
      identifier: "CompanyRegistrationId",
      description:
        "Company registration identifier used on accounting records.",
    });

  const vatRegistrationIdSchema = billingTextSchema(255)
    .pipe(Schema.brand("VatRegistrationId"))
    .annotate({
      identifier: "VatRegistrationId",
      description: "VAT registration identifier used on accounting records.",
    });

  const invoiceCountryCodeSchema = billingTextSchema(2).check(
    Schema.makeFilter((country) => invoiceCountryCodeSet.has(country), {
      message: messages.country,
    })
  );

  const invoiceBuyerAddressSchema = Schema.Struct({
    line1: billingTextSchema(180),
    line2: Schema.optional(billingTextSchema(180)),
    city: billingTextSchema(255),
    postalCode: billingTextSchema(20),
    country: invoiceCountryCodeSchema,
  }).check(
    Schema.makeFilter(({ country, postalCode }) =>
      !isPostalCodeLocale(country) ||
      validator.isPostalCode(postalCode, country)
        ? true
        : {
            path: ["postalCode"],
            issue: messages.postalCode,
          }
    )
  );

  const personalInvoiceBuyerSchema = Schema.Struct({
    kind: Schema.Literal("person"),
    legalName: billingTextSchema(180),
    address: invoiceBuyerAddressSchema,
  });

  const businessInvoiceBuyerSchema = Schema.Struct({
    kind: Schema.Literal("business"),
    legalName: billingTextSchema(180),
    companyId: companyRegistrationIdSchema,
    vatId: Schema.optional(vatRegistrationIdSchema),
    address: invoiceBuyerAddressSchema,
  });

  const invoiceBuyerSchema = Schema.Union([
    personalInvoiceBuyerSchema,
    businessInvoiceBuyerSchema,
  ]).annotate({
    identifier: "InvoiceBuyer",
    description: "Complete immutable billing identity of an issued invoice.",
  });

  return {
    companyRegistrationIdSchema,
    vatRegistrationIdSchema,
    invoiceBuyerAddressSchema,
    businessInvoiceBuyerSchema,
    invoiceBuyerSchema,
  };
};

/** An invoice buyer's billing identity, whichever messages validated it. */
export type InvoiceBuyer = ReturnType<
  typeof makeBillingIdentitySchemas
>["invoiceBuyerSchema"]["Type"];
