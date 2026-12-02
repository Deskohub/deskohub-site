import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

export const dotyposCustomers = "AnalyticsWarehouse.dotyposCustomers";

/**
 * PostHog's raw pull: its `Authorization` header and query values. The
 * backend checks the bearer token and validates `since` and `cursor`, so the
 * edge forwards them unread. The header stays redacted once decoded.
 */
export const DotyposCustomerSourceRequest = Schema.Struct({
  authorization: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  since: Schema.optionalKey(Schema.String),
  cursor: Schema.optionalKey(Schema.String),
});

const NullableString = Schema.NullOr(Schema.String);

/**
 * The only customer fields that leave Dotypos. Notes, header prints, barcodes,
 * company and VAT numbers, external and seller IDs, flags, and display
 * settings stay behind.
 */
export const DotyposCustomerSourceRow = Schema.Struct({
  id: Schema.String,
  firstName: NullableString,
  lastName: NullableString,
  companyName: NullableString,
  email: NullableString,
  phone: NullableString,
  addressLine1: NullableString,
  addressLine2: NullableString,
  city: NullableString,
  zip: NullableString,
  country: NullableString,
  birthday: NullableString,
  _discountGroupId: NullableString,
  points: NullableString,
  tags: Schema.NullOr(Schema.Array(Schema.String)),
  created: NullableString,
  versionDate: NullableString,
  deleted: Schema.Boolean,
}).annotate({
  identifier: "DotyposCustomerSourceRow",
  description: "The allowlisted Dotypos customer fields exported to PostHog.",
});

export const DotyposCustomerSourcePage = Schema.Struct({
  results: Schema.Array(DotyposCustomerSourceRow),
  next_cursor: NullableString,
}).annotate({
  identifier: "DotyposCustomerSourcePage",
  description:
    "One page of Dotypos customers; `next_cursor` is null after the last page.",
});

/** The source is off: outside production, or without a configured token. */
export class DotyposCustomerSourceDisabled extends Schema.TaggedError<DotyposCustomerSourceDisabled>()(
  "DotyposCustomerSourceDisabled",
  {}
) {}

/** The bearer token is missing or wrong. */
export class DotyposCustomerSourceUnauthorized extends Schema.TaggedError<DotyposCustomerSourceUnauthorized>()(
  "DotyposCustomerSourceUnauthorized",
  {}
) {}

/** `since` or `cursor` can't be read. */
export class InvalidDotyposCustomerSourceQuery extends Schema.TaggedError<InvalidDotyposCustomerSourceQuery>()(
  "InvalidDotyposCustomerSourceQuery",
  {}
) {}

/** The export budget is spent until `retryAfterSeconds` pass. */
export class DotyposCustomerExportBudgetSpent extends Schema.TaggedError<DotyposCustomerExportBudgetSpent>()(
  "DotyposCustomerExportBudgetSpent",
  { retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }
) {}

/** The export budget store can't be reached. */
export class DotyposCustomerExportBudgetUnavailable extends Schema.TaggedError<DotyposCustomerExportBudgetUnavailable>()(
  "DotyposCustomerExportBudgetUnavailable",
  {}
) {}

/** Dotypos rate-limited the read; retry after `retryAfterSeconds`. */
export class DotyposCustomersRateLimited extends Schema.TaggedError<DotyposCustomersRateLimited>()(
  "DotyposCustomersRateLimited",
  { retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }
) {}

/** Dotypos failed or returned a page that can't be served safely. */
export class DotyposCustomersUnavailable extends Schema.TaggedError<DotyposCustomersUnavailable>()(
  "DotyposCustomersUnavailable",
  {}
) {}

/** The source's own configuration or services could not start. */
export class DotyposCustomerSourceUnavailable extends Schema.TaggedError<DotyposCustomerSourceUnavailable>()(
  "DotyposCustomerSourceUnavailable",
  {}
) {}

export const DotyposCustomerSourceError = Schema.Union([
  DotyposCustomerSourceDisabled,
  DotyposCustomerSourceUnauthorized,
  InvalidDotyposCustomerSourceQuery,
  DotyposCustomerExportBudgetSpent,
  DotyposCustomerExportBudgetUnavailable,
  DotyposCustomersRateLimited,
  DotyposCustomersUnavailable,
  DotyposCustomerSourceUnavailable,
]);

export type DotyposCustomerSourceError = typeof DotyposCustomerSourceError.Type;

export class AnalyticsWarehouseRpcs extends RpcGroup.make(
  Rpc.make(dotyposCustomers, {
    payload: DotyposCustomerSourceRequest,
    success: DotyposCustomerSourcePage,
    error: DotyposCustomerSourceError,
  })
).middleware(CallerContext) {}
