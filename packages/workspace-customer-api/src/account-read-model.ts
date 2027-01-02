import { Schema } from "effect";
import { ReferralCode } from "./referral-code";

// The customer API and the website RPC share these response shapes. Keep
// the HTTP endpoints and phone validation for profile input out of the RPC.
const storedText = Schema.NullOr(Schema.String);

/** A customer's billing details as read from Dotypos. */
export const CustomerProfileBilling = Schema.Struct({
  kind: Schema.Literals(["personal", "business"]),
  addressLine1: storedText,
  addressLine2: storedText,
  city: storedText,
  zip: storedText,
  country: storedText,
  companyName: storedText,
  companyId: storedText,
  vatId: storedText,
}).annotate({ identifier: "CustomerProfileBilling" });
export type CustomerProfileBilling = typeof CustomerProfileBilling.Type;

/** A customer's profile as read from Dotypos. */
export const CustomerProfile = Schema.Struct({
  firstName: Schema.String,
  lastName: storedText,
  phone: storedText,
  billing: Schema.NullOr(CustomerProfileBilling),
}).annotate({ identifier: "CustomerProfile" });
export type CustomerProfile = typeof CustomerProfile.Type;

/**
 * What happened to the referral code entered at first-time completion. A
 * pending code is retried on a later account visit.
 */
export const ProfileCompletionReferralOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("applied") }),
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({
    status: Schema.Literal("not-applied"),
    reason: Schema.Literals([
      "already-referred",
      "not-eligible",
      "code-unusable",
      "profile-already-completed",
    ]),
  }),
]).annotate({ identifier: "ProfileCompletionReferralOutcome" });
export type ProfileCompletionReferralOutcome =
  typeof ProfileCompletionReferralOutcome.Type;

export const isoInstant = Schema.String.annotate({
  description: "ISO 8601 instant.",
});

export const AccountPasskey = Schema.Struct({
  id: Schema.String,
  /**
   * The customer's name for it, or the provider name the server gave it.
   * Absent for an unknown authenticator.
   */
  name: Schema.optional(Schema.String),
  /** Provider resolved from the authenticator AAGUID. */
  provider: Schema.optional(Schema.String),
  createdAt: isoInstant,
}).annotate({ identifier: "AccountPasskey" });
export type AccountPasskey = typeof AccountPasskey.Type;

/** An AI assistant the customer let use their account. */
export const CustomerAgentConnection = Schema.Struct({
  /** The customer's consent; disconnecting removes it. */
  id: Schema.String,
  /** The name from the assistant's metadata; absent when it gives none. */
  name: Schema.optional(Schema.String),
  /** The host the assistant's metadata lives on. */
  host: Schema.optional(Schema.String),
  /** What the customer allowed, in the consent page's order. */
  scopes: Schema.Array(Schema.String),
  /** Whether the administrator also let it use the administration. */
  administration: Schema.Boolean,
  connectedAt: isoInstant,
}).annotate({ identifier: "CustomerAgentConnection" });
export type CustomerAgentConnection = typeof CustomerAgentConnection.Type;

export const CustomerAvatar = Schema.Struct({
  url: Schema.String,
  version: Schema.optional(Schema.Int),
}).annotate({ identifier: "CustomerAvatar" });
export type CustomerAvatar = typeof CustomerAvatar.Type;

/** `hidden` while avatars aren't released. */
export const CustomerAvatarPresentation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("hidden") }),
  Schema.Struct({
    kind: Schema.Literal("available"),
    avatar: Schema.NullOr(CustomerAvatar),
  }),
]).annotate({ identifier: "CustomerAvatarPresentation" });
export type CustomerAvatarPresentation = typeof CustomerAvatarPresentation.Type;

export const Money = Schema.Struct({
  /** The amount in minor units of `exponent`. */
  value: Schema.Int,
  exponent: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
}).annotate({ identifier: "Money" });
export type Money = typeof Money.Type;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ReferralAccountSummary = Schema.Struct({
  code: ReferralCode,
  /** Every customer who joined with this customer's referral. */
  inviteeCount: count,
  /** Invited customers who currently count toward the referrer discount. */
  eligibleInviteeCount: count,
  /** Exact percentage as a canonical decimal, without a percent sign. */
  discount: Schema.String,
  /**
   * Referral discounts applied to the customer's own paid bookings, less
   * refunds, one positive total per currency, ordered by currency code.
   */
  savings: Schema.Array(Money),
}).annotate({ identifier: "ReferralAccountSummary" });
export type ReferralAccountSummary = typeof ReferralAccountSummary.Type;

/**
 * The account referral summary with the customer's absolute share link and
 * the programme's discounts: per eligible invitee and for the invitee.
 */
export const ReferralAccountOverview = Schema.Struct({
  summary: ReferralAccountSummary,
  shareUrl: Schema.String,
  /**
   * The referrer discount one eligible invitee earns, as an exact
   * percentage like `summary.discount`. Optional, so a client keeps
   * reading a Workspace from before it.
   */
  discountPerInvitee: Schema.optional(Schema.String),
  /**
   * The discount an invited customer gets on their first booking, as an
   * exact percentage like `summary.discount`. Optional for the same reason.
   */
  invitationDiscount: Schema.optional(Schema.String),
  /**
   * The currency savings are counted in while `summary.savings` is still
   * empty, so a client can show a zero amount. Optional for the same reason.
   */
  savingsCurrency: Schema.optional(Schema.String),
}).annotate({ identifier: "ReferralAccountOverview" });
export type ReferralAccountOverview = typeof ReferralAccountOverview.Type;

/** An order the website booked: the ID its status and door code go by. */
export const CustomerReservationOrderId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "CustomerReservationOrderId",
  description: "Opaque identifier of an order booked on the website.",
});
export type CustomerReservationOrderId = typeof CustomerReservationOrderId.Type;

/** The cowork tiers a reservation can have, current and historical. */
export const CustomerCoworkTier = Schema.Literals([
  "basic",
  "plus",
  "profi",
  "open-space",
  "reserved-desk",
]).annotate({ identifier: "CustomerCoworkTier" });
export type CustomerCoworkTier = typeof CustomerCoworkTier.Type;

/**
 * The other party of a reservation in the history: the customer the account
 * booked it for, or the account that booked it for the account's own
 * customer. A name that couldn't be read is null; a deleted author is never
 * named.
 */
export const CustomerReservationParty = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("booked-for"),
    customerName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("booked-by"),
    authorName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("booked-by-deleted-account") }),
]).annotate({ identifier: "CustomerReservationParty" });
export type CustomerReservationParty = typeof CustomerReservationParty.Type;

export const CustomerReservationStatus = Schema.Literals([
  "cancelled",
  "confirmed",
  "pending",
  "requires-attention",
]).annotate({ identifier: "CustomerReservationStatus" });
export type CustomerReservationStatus = typeof CustomerReservationStatus.Type;

/** Whether the customer can withdraw from an order now, and until when. */
export const CustomerReservationWithdrawalAvailability = Schema.Struct({
  eligible: Schema.Boolean,
  periodEndsAt: isoInstant,
}).annotate({ identifier: "CustomerReservationWithdrawalAvailability" });
