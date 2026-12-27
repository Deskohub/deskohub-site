import { Data, Schema } from "effect";

export const customerAccountIdSchema = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(255)
)
  .pipe(Schema.brand("CustomerAccountId"))
  .annotate({
    identifier: "CustomerAccountId",
    description: "Opaque identifier assigned by Better Auth.",
  });

export type CustomerAccountId = typeof customerAccountIdSchema.Type;

export type CustomerAccountAccessFailure =
  | "not-configured"
  | "unauthenticated"
  | "unverified-email"
  | "link-required"
  | "unavailable";

export type CustomerAccountLinkFailure =
  | "not-found"
  | "ambiguous"
  | "unusable"
  | "claimed"
  | "deletion-requested";

export type CustomerAccountFailureCode =
  | "account-link.claim"
  | "account-link.lock"
  | "account-link.read"
  | "account-link.unlink"
  | "account-locale-preference.read"
  | "account-locale-preference.write"
  | "account.deletion-state"
  | "account.review"
  | "authentication.agent-connections"
  | "authentication.agent-token"
  | "authentication.passkeys"
  | "authentication.session"
  | "dotypos.customer-expiration"
  | "dotypos.customer-lookup"
  | "referral.signup-acknowledge";

export class CustomerAccountFailureCause extends Data.TaggedError(
  "CustomerAccountFailureCause"
)<{
  readonly code: CustomerAccountFailureCode;
  /** The failed read or write itself, for the log only. */
  readonly cause?: unknown;
}> {}

/**
 * The closed classification of an authoritative session-read rejection.
 * Each value names one recognized failure mechanism — a Better Auth rate
 * limit, a lost Next.js request scope, or a Better Auth API rejection —
 * so a fail-closed read stays diagnosable from telemetry without ever
 * carrying the raw failure. Values are low-cardinality and safe to log.
 */
export type CustomerSessionReadDiagnostic =
  | "authentication.session.rate-limited"
  | "authentication.session.request-context"
  | "authentication.session.api-error"
  | "authentication.session.unclassified";

export class CustomerAccountAccessError extends Data.TaggedError(
  "CustomerAccountAccessError"
)<{
  readonly reason: CustomerAccountAccessFailure;
  readonly linkReason?: CustomerAccountLinkFailure;
  readonly cause?: CustomerAccountFailureCause;
  readonly diagnostic?: CustomerSessionReadDiagnostic;
}> {}

export const customerAccountUnavailable = (
  code: CustomerAccountFailureCode,
  cause?: unknown
) =>
  new CustomerAccountAccessError({
    reason: "unavailable",
    cause: new CustomerAccountFailureCause({
      code,
      ...(cause !== undefined && { cause }),
    }),
  });

export const mapCustomerAccountFailure =
  (code: CustomerAccountFailureCode) =>
  <E>(error: E): CustomerAccountAccessError =>
    error instanceof CustomerAccountAccessError
      ? error
      : customerAccountUnavailable(code, error);

/**
 * No Dotypos customer matches the verified email, so the account completes
 * its profile, which creates one.
 */
export const isCustomerProfileMissing = (error: CustomerAccountAccessError) =>
  error.reason === "link-required" && error.linkReason === "not-found";

/**
 * Whether the session is refused rather than unreadable. The `unavailable`
 * reason means a session, link, lock, or Dotypos read failed, except for a
 * review account, which never has a Dotypos customer.
 */
export const isCustomerAccountAccessDenial = (
  error: CustomerAccountAccessError
) => error.reason !== "unavailable" || error.cause?.code === "account.review";

/**
 * Whether `error` is the account's own refusal, such as a signed-out caller,
 * rather than a failure to log. Sign-in without its configuration is a fault,
 * although the caller is refused.
 */
export const isCustomerAccountRefusal = <E>(error: E) =>
  error instanceof CustomerAccountAccessError &&
  error.reason !== "not-configured" &&
  isCustomerAccountAccessDenial(error);

/** Why only support can link the account to its Dotypos customer. */
export type CustomerAccountSupportReason = Extract<
  CustomerAccountLinkFailure,
  "ambiguous" | "unusable" | "claimed"
>;

const supportLinkReasons: ReadonlySet<CustomerAccountLinkFailure> =
  new Set<CustomerAccountLinkFailure>(["ambiguous", "unusable", "claimed"]);

/**
 * The verified email's Dotypos customers can't be linked safely, so only
 * support can connect the account to its history.
 */
export const isCustomerAccountSupportRequired = (
  error: CustomerAccountAccessError
): error is CustomerAccountAccessError & {
  readonly linkReason: CustomerAccountSupportReason;
} =>
  error.reason === "link-required" &&
  error.linkReason !== undefined &&
  supportLinkReasons.has(error.linkReason);
