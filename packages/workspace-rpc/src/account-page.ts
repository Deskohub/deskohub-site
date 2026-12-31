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
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { AccountAccessRefused } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

// The website can rebook a Team Table, including its end time. The native
// selection contract has no Team Table and must not silently lose that visit.
const date = CustomerPlainDate.pipe(Schema.brand("PlainDate"));
const bookedSelection = Schema.Struct({
  selection: Schema.Struct({
    family: Schema.Literals(["cowork", "meeting-room", "office", "table"]),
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
    avatar: CustomerAvatarPresentation,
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
 * The customer's assistant-connection session state, without exposing identity
 * or profile fields. Operational failures answer with `AccountAccessRefused`.
 */
export const AccountAgentSession = Schema.Literals([
  "signed-out",
  "signed-in",
  "deletion-pending",
]);

export type AccountAgentSession = typeof AccountAgentSession.Type;

/** Authenticate the API host before CallerContext reads the customer's session. */
export class RequireAccountPageHost extends RpcMiddleware.Service<RequireAccountPageHost>()(
  "@deskohub/workspace-rpc/RequireAccountPageHost",
  { error: AccountAccessRefused }
) {}

// The page itself resolves signed-out and pending sessions. Only the API
// knows which account the forwarded session can see.
export class AccountPageRpcs extends RpcGroup.make(
  Rpc.make("Account.page", {
    payload: AccountPageRequest,
    success: Mutation(AccountPage),
    error: AccountAccessRefused,
  }),
  // Installed-only read-only session check for assistant connect and consent
  // pages: preserves deletion-pending and operational failures distinctly.
  Rpc.make("Account.agentSession", {
    success: AccountAgentSession,
    error: AccountAccessRefused,
  })
)
  .middleware(CallerContext)
  .middleware(RequireAccountPageHost) {}
