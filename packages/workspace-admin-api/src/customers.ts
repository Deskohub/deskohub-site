import { Schema } from "effect";

export const AdministrationCustomerSearchQuery = Schema.Struct({
  query: Schema.Trim.check(
    Schema.isMinLength(2),
    Schema.isMaxLength(100),
    Schema.isPattern(/^[^|;]+$/)
  ),
});
export type AdministrationCustomerSearchQuery =
  typeof AdministrationCustomerSearchQuery.Type;

/** Whether a customer search found one customer, none or several. */
export const AdministrationCustomerSearchOutcome = Schema.Literals([
  "matched",
  "not-found",
  "ambiguous",
]);

export const AdministrationCustomerMarketingConsent = Schema.Struct({
  documentHash: Schema.String,
  locale: Schema.String,
  grantedAt: Schema.String,
  withdrawnAt: Schema.NullOr(Schema.String),
});
export type AdministrationCustomerMarketingConsent =
  typeof AdministrationCustomerMarketingConsent.Type;
