import { supportedLocales } from "@deskohub/i18n/locale-registry";
import {
  AccountPasskey,
  CustomerAgentConnection,
  CustomerAvatarPresentation,
  CustomerCoworkTier,
  CustomerProfile,
  CustomerReservationOrderId,
  CustomerReservationParty,
  CustomerReservationStatus,
  CustomerReservationWithdrawalAvailability,
  ProfileCompletionReferralOutcome,
  ReferralAccountSummary,
} from "@deskohub/workspace-customer-api/account-read-model";
import {
  CustomerBookableCoworkTier,
  CustomerCoworkStay,
  CustomerMeetingRoomDuration,
  CustomerMonitorOption,
  CustomerPlainDate,
  CustomerStartTime,
} from "@deskohub/workspace-customer-api/customer-booking-selection";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AccountAccessRefused, RequireCustomerApiHost } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

const reservationFamily = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
  "table",
]);

// The website can rebook a Team Table, including its end time. The native
// selection contract has no Team Table and must not silently lose that visit.
const date = CustomerPlainDate.pipe(Schema.brand("PlainDate"));
const bookedSelection = Schema.Struct({
  selection: Schema.Struct({
    family: reservationFamily,
    date,
    endDate: Schema.optionalKey(date),
    startTime: Schema.optionalKey(CustomerStartTime),
    endTime: Schema.optionalKey(CustomerStartTime),
    duration: Schema.optionalKey(CustomerMeetingRoomDuration),
    seats: Schema.optionalKey(Schema.Int),
    tier: Schema.optionalKey(CustomerBookableCoworkTier),
    stay: Schema.optionalKey(CustomerCoworkStay),
    coffee: Schema.optionalKey(Schema.Boolean),
    monitorOption: Schema.optionalKey(CustomerMonitorOption),
  }),
  earlySetup: Schema.optionalKey(Schema.Literal(true)),
});

// The page includes the confirmed visit's placement. It never requests door
// access or serializes a todayAccess field.
const reservation = Schema.Struct({
  id: Schema.String,
  workspaceReservationId: Schema.optionalKey(CustomerReservationOrderId),
  reviewSandbox: Schema.optionalKey(Schema.Literal(true)),
  settlement: Schema.optionalKey(
    Schema.Literals(["paid", "free", "entry-pack"])
  ),
  party: Schema.optionalKey(CustomerReservationParty),
  product: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("cowork"), tier: CustomerCoworkTier }),
    Schema.Struct({ kind: Schema.Literal("meeting-room") }),
    Schema.Struct({ kind: Schema.Literal("office") }),
    Schema.Struct({ kind: Schema.Literal("table") }),
    Schema.Struct({ kind: Schema.Literal("other") }),
  ]),
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  setupStartsAt: Schema.optionalKey(Schema.String),
  seats: Schema.NullOr(Schema.Int),
  status: CustomerReservationStatus,
  productName: Schema.optionalKey(Schema.String),
  accessStartsAt: Schema.optionalKey(Schema.String),
  accessEndsAt: Schema.optionalKey(Schema.String),
  bookedSelection: Schema.optionalKey(bookedSelection),
  withdrawal: Schema.optionalKey(CustomerReservationWithdrawalAvailability),
  onSite: Schema.optionalKey(
    Schema.Struct({
      table: Schema.optionalKey(
        Schema.Struct({
          mode: Schema.Literals(["assigned", "shared"]),
          name: Schema.String,
        })
      ),
      network: Schema.Struct({ ssid: Schema.String, password: Schema.String }),
    })
  ),
});

const history = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("available"),
    groups: Schema.Struct({
      current: Schema.Array(reservation),
      past: Schema.Array(reservation),
      unavailable: Schema.Array(reservation),
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "email-unverified",
      "link-required",
      "provider-unavailable",
    ]),
  }),
]);

const [hiddenAvatar, availableAvatar] = CustomerAvatarPresentation.members;

/**
 * The app contract's avatar with the fact only a browser page needs: its
 * photo goes straight to the media provider, through `Avatar.prepareUpload`.
 * The app contract keeps uploading through its own endpoint and has no such
 * field.
 */
const pageAvatar = Schema.Union([
  hiddenAvatar,
  Schema.Struct({
    ...availableAvatar.fields,
    directUpload: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

const session = {
  email: Schema.String,
  deletion: Schema.Literals(["offered", "pending", "withheld"]),
  localePreference: Schema.optionalKey(Schema.Literals(supportedLocales)),
  passkeys: Schema.optionalKey(
    Schema.Struct({
      accountId: Schema.String,
      passkeys: Schema.NullOr(Schema.Array(AccountPasskey)),
    })
  ),
  assistants: Schema.optionalKey(
    Schema.NullOr(Schema.Array(CustomerAgentConnection))
  ),
};

export const AccountPage = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unauthenticated") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
  Schema.Struct({
    kind: Schema.Literal("authenticated-unavailable"),
    ...session,
  }),
  Schema.Struct({ kind: Schema.Literal("deletion-pending"), ...session }),
  Schema.Struct({
    kind: Schema.Literal("review-account"),
    ...session,
    history,
  }),
  Schema.Struct({
    kind: Schema.Literal("support-required"),
    ...session,
    history: Schema.optionalKey(history),
  }),
  Schema.Struct({
    kind: Schema.Literal("completion-required"),
    ...session,
    referralsEnabled: Schema.Boolean,
    referralCode: Schema.optionalKey(ReferralCode),
    history: Schema.optionalKey(history),
  }),
  Schema.Struct({
    kind: Schema.Literal("linked"),
    ...session,
    profile: CustomerProfile,
    avatar: pageAvatar,
    referralsEnabled: Schema.Boolean,
    // The account loader includes this key with an undefined value when
    // referrals are disabled or their own provider fails.
    referrals: Schema.optional(
      Schema.Struct({
        summary: ReferralAccountSummary,
        shareUrl: Schema.String,
        discountPerInvitee: Schema.String,
        invitationDiscount: Schema.String,
        savingsCurrency: Schema.String,
      })
    ),
    signupReferral: Schema.optionalKey(ProfileCompletionReferralOutcome),
    rememberedReferralCodeUsed: Schema.optionalKey(Schema.Literal(true)),
    history,
  }),
]);

export type AccountPage = typeof AccountPage.Type;

export const AccountPageRequest = Schema.Struct({
  referralCode: Schema.optionalKey(Schema.String),
});

/**
 * The reservation family whose form is opening. The session alone names the
 * customer, so the request carries no account or customer ID.
 */
export const ReservationCheckoutAccountRequest = Schema.Struct({
  kind: reservationFamily,
});

const reservationContact = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
  phone: Schema.NullOr(Schema.String),
});

/** The account a reservation form's contact step opens with. */
const ReservationCheckoutAccount = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({
    status: Schema.Literal("profile-missing"),
    email: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("linked"),
    customer: Schema.Struct({
      contact: reservationContact,
      hasMarketingConsent: Schema.Boolean,
      lastReservation: Schema.optionalKey(
        Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("cowork"),
            entryTier: CustomerBookableCoworkTier,
            coffee: Schema.Boolean,
            monitorOption: Schema.optionalKey(CustomerMonitorOption),
          }),
          Schema.Struct({
            kind: Schema.Literal("meeting-room"),
            duration: CustomerMeetingRoomDuration,
          }),
          Schema.Struct({
            kind: Schema.Literal("office"),
            dayCount: Schema.Int,
            seats: Schema.Int,
          }),
          Schema.Struct({ kind: Schema.Literal("table"), seats: Schema.Int }),
        ])
      ),
    }),
  }),
  Schema.Struct({ status: Schema.Literal("support-required") }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("review-account"),
    contact: reservationContact,
  }),
]);

/**
 * The customer's assistant-connection session state, without exposing identity
 * or profile fields. Operational failures answer with `AccountAccessRefused`.
 */
export const AccountAgentSession = Schema.Literals([
  "signed-out",
  "signed-in",
  "deletion-pending",
]);

export type AccountAgentSession = typeof AccountAgentSession.Type;

/**
 * The profile the session's account holds now, or null while it has no linked
 * customer.
 */
const AccountStoredProfile = Schema.Struct({
  profile: Schema.NullOr(CustomerProfile),
});

export const AccountAgentConsentRequest = Schema.Struct({
  clientId: Schema.String,
  administration: Schema.Boolean,
});

export type AccountAgentConsentRequest = typeof AccountAgentConsentRequest.Type;

/**
 * The public display fields of an AI assistant client shown on the consent
 * page. Never carries client secrets, tokens, or caller identity.
 */
export const AccountAgentConsentClient = Schema.Struct({
  name: Schema.NonEmptyString,
  host: Schema.optionalKey(Schema.NonEmptyString),
});

export type AccountAgentConsentClient = typeof AccountAgentConsentClient.Type;

/**
 * The signed-in customer's consent-page decision inputs, read over the
 * API's own client directory and (when requested) administrator grants,
 * without returning identity, credentials, or grant authority.
 */
export const AccountAgentConsent = Schema.Struct({
  client: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("found"),
      client: AccountAgentConsentClient,
    }),
    Schema.Struct({ status: Schema.Literal("unknown") }),
    Schema.Struct({ status: Schema.Literal("unavailable") }),
  ]),
  administrator: Schema.Union([Schema.Boolean, Schema.Literal("unavailable")]),
});

export type AccountAgentConsent = typeof AccountAgentConsent.Type;

// The page itself resolves signed-out and pending sessions. Only the API
// knows which account the forwarded session can see.
export class AccountPageRpcs extends RpcGroup.make(
  Rpc.make("Account.page", {
    payload: AccountPageRequest,
    success: Mutation(AccountPage),
    error: AccountAccessRefused,
  }),
  // The account read for a reservation form. It may link the
  // session's account to its exact-email customer, as the account page does.
  Rpc.make("Account.reservationCheckout", {
    payload: ReservationCheckoutAccountRequest,
    success: Mutation(ReservationCheckoutAccount),
    error: AccountAccessRefused,
  }),
  // The read-only session check for assistant connect and consent
  // pages: preserves deletion-pending and operational failures distinctly.
  Rpc.make("Account.agentSession", {
    success: AccountAgentSession,
    error: AccountAccessRefused,
  }),
  // The read-only consent decision reads for the assistant consent
  // page: re-checks the authenticated caller and reads the host client
  // directory and (only when requested) the caller's administrator grant.
  Rpc.make("Account.agentConsent", {
    payload: AccountAgentConsentRequest,
    success: AccountAgentConsent,
    error: AccountAccessRefused,
  }),
  // For a form whose save got an unclear answer. Unlike the account page, it
  // never links or creates a customer for the account.
  Rpc.make("Account.storedProfile", {
    success: AccountStoredProfile,
    error: AccountAccessRefused,
  })
)
  .middleware(CallerContext)
  .middleware(RequireCustomerApiHost) {}
