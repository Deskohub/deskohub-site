import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";

/** Why an account is refused, wherever a contract says so. */
export const accountRefusalFields = {
  reason: Schema.Literals([
    "not-configured",
    "unauthenticated",
    "unverified-email",
    "link-required",
    "unavailable",
  ]),
  linkReason: Schema.optional(
    Schema.Literals([
      "not-found",
      "ambiguous",
      "unusable",
      "claimed",
      "deletion-requested",
    ])
  ),
};

/**
 * Why the account refused or couldn't serve the operation, as the website's
 * account sections classify it. `code` names the fixed, non-PII cause of an
 * `unavailable` refusal.
 */
export class AccountAccessRefused extends Schema.TaggedError<AccountAccessRefused>()(
  "AccountAccessRefused",
  {
    ...accountRefusalFields,
    code: Schema.optional(
      Schema.Literals([
        "account-link.claim",
        "account-link.lock",
        "account-link.read",
        "account-link.unlink",
        "account-locale-preference.read",
        "account-locale-preference.write",
        "account.deletion-state",
        "account.review",
        "authentication.agent-connections",
        "authentication.agent-token",
        "authentication.passkeys",
        "authentication.session",
        "dotypos.customer-expiration",
        "dotypos.customer-lookup",
        "referral.signup-acknowledge",
      ])
    ),
  }
) {}

/**
 * Verifies the API host before `CallerContext` reads the customer's session.
 * The host must state that it is ordinary, or be a preview that proves its
 * whole installation.
 */
export class RequireCustomerApiHost extends RpcMiddleware.Service<RequireCustomerApiHost>()(
  "@deskohub/workspace-rpc/RequireCustomerApiHost",
  { error: AccountAccessRefused }
) {}

const OptionalText = Schema.optional(Schema.String);

const addressFields = {
  addressLine1: OptionalText,
  addressLine2: OptionalText,
  city: OptionalText,
  zip: OptionalText,
  country: OptionalText,
};

/**
 * The profile as the visitor entered it, phone as text. The backend reads it
 * through the customer API's profile schemas in the request's phone region.
 */
const ProfileInput = {
  firstName: Schema.String,
  lastName: OptionalText,
  phone: OptionalText,
  billing: Schema.optional(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("personal"), ...addressFields }),
      Schema.Struct({
        kind: Schema.Literal("business"),
        ...addressFields,
        companyName: Schema.String,
        companyId: OptionalText,
        vatId: OptionalText,
      }),
    ])
  ),
};

const ProfileCompletionReferralOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["applied", "pending"]) }),
  Schema.Struct({
    status: Schema.Literal("not-applied"),
    reason: Schema.Literals([
      "already-referred",
      "not-eligible",
      "code-unusable",
      "profile-already-completed",
    ]),
  }),
]);

/** A profile as the visitor entered it, read with this default phone region. */
export const AccountProfileUpdateRequest = Schema.Struct({
  phoneRegion: Schema.NonEmptyString,
  profile: Schema.Struct(ProfileInput),
});

/**
 * First-time completion. `rememberedReferralCode` is the browser's remembered
 * referral cookie, which the website keeps; the result says when to forget it.
 */
export const AccountProfileCompletionRequest = Schema.Struct({
  phoneRegion: Schema.NonEmptyString,
  profile: Schema.Struct({
    ...ProfileInput,
    referralCode: OptionalText,
    prefilledReferralCode: OptionalText,
  }),
  rememberedReferralCode: Schema.optional(Schema.String),
});

const ProfileCompletion = Schema.Union([
  Schema.Struct({ status: Schema.Literal("referral-code-unavailable") }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    referral: Schema.optionalKey(ProfileCompletionReferralOutcome),
  }),
]);

export const AccountLocalePreferenceRequest = Schema.Struct({
  locale: Schema.Literals(supportedLocales),
});

export const AccountAresLookupRequest = Schema.Struct({ ico: Schema.String });

const AresLookupOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    company: Schema.Struct({
      companyName: OptionalText,
      companyId: OptionalText,
      vatId: OptionalText,
      addressLine1: OptionalText,
      addressLine2: OptionalText,
      city: OptionalText,
      zip: OptionalText,
      country: OptionalText,
    }),
  }),
  Schema.Struct({ status: Schema.Literal("invalid-ico") }),
  Schema.Struct({ status: Schema.Literal("not-found") }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);

const CustomerLink = Schema.Struct({
  accountId: Schema.NullOr(Schema.NonEmptyString),
  dotyposCustomerId: Schema.NullOr(Schema.NonEmptyString),
});

/**
 * A deletion's outcome. `setCookies` are the Set-Cookie headers Better Auth
 * answered, which clear the browser's session cookies; the website applies
 * them. Only a deletion carries any, and only a deletion requests the
 * anonymisation of the deleted account's PostHog person, which the website
 * runs after its response.
 */
const AccountDeletion = Schema.Struct({
  deletion: Schema.Struct({
    status: Schema.Literals([
      "deleted",
      "reauthentication-required",
      "refused",
      "failed",
    ]),
  }),
  setCookies: Schema.Array(Schema.String),
  personAnonymisation: Schema.NullOr(
    Schema.Struct({
      reason: Schema.Literal("deleted-account"),
      accountId: Schema.NonEmptyString,
    })
  ),
});

export class AccountRpcs extends RpcGroup.make(
  Rpc.make("Account.updateProfile", {
    payload: AccountProfileUpdateRequest,
    success: Mutation(Schema.Struct({ status: Schema.Literal("updated") })),
    error: AccountAccessRefused,
  }).middleware(RequireCustomer),
  Rpc.make("Account.completeProfile", {
    payload: AccountProfileCompletionRequest,
    success: Mutation(
      Schema.Struct({
        completion: ProfileCompletion,
        forgetRememberedReferral: Schema.Boolean,
      })
    ),
    error: AccountAccessRefused,
  }).middleware(RequireCustomer),
  // The verified session suffices: the account section's recheck refuses a
  // pending deletion under the lock, as the local save does.
  Rpc.make("Account.updateLocalePreference", {
    payload: AccountLocalePreferenceRequest,
    success: Mutation(Schema.Struct({ status: Schema.Literal("saved") })),
    error: AccountAccessRefused,
  }),
  Rpc.make("Account.lookupAresBusiness", {
    payload: AccountAresLookupRequest,
    success: AresLookupOutcome,
    error: AccountAccessRefused,
  }),
  // The verified session suffices: an account whose deletion already
  // awaits completion must be able to retry, and the backend answers a
  // missing or stale session with `reauthentication-required`.
  Rpc.make("Account.deleteAccount", {
    success: Mutation(AccountDeletion),
    error: AccountAccessRefused,
  }),
  // Signed-out, deletion-pending and review sessions answer too.
  Rpc.make("Account.customerLink", {
    success: CustomerLink,
    error: AccountAccessRefused,
  }),
  // The saved preference the website's locale chain applies. A pending
  // deletion keeps it; a guest, an unverified email, or a failed session
  // read has none, so today's backend never refuses.
  Rpc.make("Account.savedLocalePreference", {
    success: Schema.NullOr(Schema.Literals(supportedLocales)),
    error: AccountAccessRefused,
  }),
  // Whether the current request carries a usable verified customer session.
  // Pending deletion and review sessions answer true, matching the website's
  // local check; guests, unverified emails, and failed session reads answer
  // false without carrying any personal data or grants.
  Rpc.make("Account.isSignedIn", {
    success: Schema.Boolean,
    error: AccountAccessRefused,
  })
).middleware(CallerContext) {}
