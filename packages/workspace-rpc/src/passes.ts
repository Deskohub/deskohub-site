import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { AccountAccessRefused } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";

const orderId = Schema.String.check(Schema.isUUID());
const plainDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const passTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const entryPackSize = Schema.Literals([5, 10]);

const AccountEntryPack = Schema.Struct({
  orderId,
  tier: passTier,
  entryCount: Schema.Int,
  entriesLeft: Schema.Int,
  boughtAt: Schema.optionalKey(Schema.String),
  validUntil: plainDate,
  status: Schema.Literals(["active", "expired", "depleted", "ended"]),
  bookable: Schema.Boolean,
  canViewOrderStatus: Schema.Boolean,
  gift: Schema.optionalKey(
    Schema.Struct({ buyerName: Schema.optionalKey(Schema.String) })
  ),
});

const AccountBoughtPassGift = Schema.Struct({
  orderId,
  invitation: Schema.Literals(["not_sent", "pending", "sent", "failed"]),
  claimed: Schema.Boolean,
  canResend: Schema.Boolean,
  maskedHolderEmail: Schema.optionalKey(Schema.String),
  product: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("entry-pack"),
      tier: passTier,
      size: entryPackSize,
    }),
    Schema.Struct({ kind: Schema.Literal("unlimited"), tier: passTier }),
  ]),
});

export const AccountEntryPacks = Schema.Union([
  Schema.Literal("unavailable"),
  Schema.Struct({
    held: Schema.Array(AccountEntryPack),
    boughtForOthers: Schema.Array(AccountBoughtPassGift),
  }),
]);

const unlimitedSummary = {
  orderId,
  tier: passTier,
  boughtAt: Schema.optionalKey(Schema.String),
  boughtForYou: Schema.Boolean,
  firstDay: plainDate,
  lastDay: plainDate,
  seating: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("shared") }),
    Schema.Struct({
      kind: Schema.Literal("assigned"),
      name: Schema.optionalKey(Schema.String),
    }),
  ]),
  canViewOrderStatus: Schema.Boolean,
  renewable: Schema.Boolean,
  autoRenewal: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        status: Schema.Literal("pending"),
        canChangeCard: Schema.optionalKey(Schema.Literal(true)),
        /**
         * The renewal date has come and the next pass isn't active yet.
         */
        inProgress: Schema.optionalKey(Schema.Literal(true)),
        latestCardOrderId: Schema.optionalKey(Schema.String),
        nextRenewalOn: plainDate,
        amount: Schema.Struct({
          value: Schema.Int,
          exponent: Schema.Int,
          currency: Schema.String,
        }),
      }),
      Schema.Struct({
        status: Schema.Literals(["cancelled", "unavailable"]),
        /** The charge had begun before the stop and can still buy a pass. */
        inProgress: Schema.optionalKey(Schema.Literal(true)),
        reason: Schema.optionalKey(Schema.Literals(["customer", "replaced"])),
        /** Why renewal stopped without the customer's doing. */
        failure: Schema.optionalKey(
          Schema.Literals(["payment-failed", "not-renewed"])
        ),
      }),
    ])
  ),
};

export const AccountUnlimitedPasses = Schema.Array(
  Schema.Union([
    Schema.Struct({ ...unlimitedSummary, status: Schema.Literal("upcoming") }),
    Schema.Struct({
      ...unlimitedSummary,
      status: Schema.Literal("active"),
      day: Schema.Int,
      totalDays: Schema.Int,
      daysLeft: Schema.Int,
    }),
    Schema.Struct({
      ...unlimitedSummary,
      status: Schema.Literals(["expired", "ended"]),
    }),
  ])
);

/** `restored` names the Entry pack a reopened reservation holds a date on. */
export const CoworkBookingPassesRequest = Schema.Struct({
  restored: Schema.optionalKey(
    Schema.Struct({ passId: orderId, reservationId: Schema.NonEmptyString })
  ),
});

/** The caller's passes as the Cowork form uses them. */
export const CoworkBookingPasses = Schema.Struct({
  bookingPasses: Schema.Struct({
    packs: Schema.Array(
      Schema.Struct({
        id: orderId,
        tier: passTier,
        entryCount: entryPackSize,
        entriesLeft: Schema.Int,
        validFrom: plainDate,
        validUntil: plainDate,
        unavailableDates: Schema.optionalKey(Schema.Array(plainDate)),
      })
    ),
    claimedDates: Schema.Array(plainDate),
  }),
  passPurchaseOffered: Schema.Boolean,
});

export const UnlimitedStartDatesRequest = Schema.Struct({
  startsOn: Schema.optionalKey(plainDate),
  /** Not read any more: the server finds the buyer's unpaid orders itself. */
  predecessorOrderIds: Schema.optionalKey(
    Schema.Array(orderId).check(Schema.isMaxLength(16))
  ),
});

const startDates = Schema.Array(plainDate);

export const UnlimitedStartDates = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    today: plainDate,
    lastStartDate: plainDate,
    starts: Schema.Struct({
      "open-space": startDates,
      "reserved-desk": startDates,
      "reserved-desk-workstation": Schema.Struct({
        "2x27-qhd": startDates,
        "2x32-qhd": startDates,
        "2x27-4k": startDates,
        "2x32-4k": startDates,
      }),
    }),
  }),
]);

export const EntryPackGiftInvitationRequest = Schema.Struct({
  secret: Schema.String,
});

/** The invitation a gift link prefills sign-in with; null when it is not usable. */
export const EntryPackGiftInvitation = Schema.NullOr(
  Schema.Struct({
    orderId,
    email: Schema.String,
    holderAccountId: Schema.String,
  })
);

/**
 * Where a gift link takes this visitor: the login email to offer and the pass
 * to open once signed in. Null when the link isn't usable, or when the
 * visitor is signed in to an account that can't open the gift, which are
 * deliberately the same answer. It never names the holder's account.
 */
export const EntryPackGiftSignIn = Schema.NullOr(
  Schema.Struct({
    orderId,
    email: Schema.String,
    alreadySignedIn: Schema.Boolean,
  })
);

export const PassOrderRequest = Schema.Struct({ orderId });

export const EntryPackInvitationResend = Schema.Literals([
  "queued",
  "unavailable",
]);

export const UnlimitedAutoRenewalCancellation = Schema.Literals([
  "cancelled",
  "unavailable",
]);

export class PassesUnavailable extends Schema.TaggedError<PassesUnavailable>()(
  "PassesUnavailable",
  {}
) {}

/** Verifies the host before `CallerContext` reads a session. */
export class RequirePassesHost extends RpcMiddleware.Service<RequirePassesHost>()(
  "@deskohub/workspace-rpc/RequirePassesHost",
  { error: PassesUnavailable }
) {}

// The last middleware runs first, before CallerContext reads a session.
const HostGuardedPassesRpcs = RpcGroup.make(
  // Any caller may ask: one without an active session holds no pass and may
  // buy one, as on the website's own form.
  Rpc.make("Passes.coworkBookingPasses", {
    payload: CoworkBookingPassesRequest,
    success: CoworkBookingPasses,
    error: PassesUnavailable,
  }),
  // Decides with the caller's own session. A session that can't be read fails
  // the call rather than reading as signed out.
  Rpc.make("Passes.entryPackGiftSignIn", {
    payload: EntryPackGiftInvitationRequest,
    success: EntryPackGiftSignIn,
    error: PassesUnavailable,
  })
)
  .middleware(CallerContext)
  .middleware(RequirePassesHost);

export class PassesRpcs extends RpcGroup.make(
  Rpc.make("Passes.accountEntryPacks", {
    payload: Schema.Struct({}),
    success: Mutation(AccountEntryPacks),
    error: PassesUnavailable,
  }).middleware(RequireCustomer),
  Rpc.make("Passes.accountUnlimitedPasses", {
    payload: Schema.Struct({}),
    success: Mutation(AccountUnlimitedPasses),
    error: PassesUnavailable,
  }).middleware(RequireCustomer),
  Rpc.make("Passes.unlimitedStartDates", {
    payload: UnlimitedStartDatesRequest,
    success: UnlimitedStartDates,
    error: PassesUnavailable,
  }),
  Rpc.make("Passes.resolveEntryPackGiftInvitation", {
    payload: EntryPackGiftInvitationRequest,
    success: EntryPackGiftInvitation,
    error: PassesUnavailable,
  }),
  // The account standing decides: a review account or a session without
  // one answers unavailable, as the website's resend does.
  Rpc.make("Passes.resendEntryPackInvitation", {
    payload: PassOrderRequest,
    success: EntryPackInvitationResend,
    error: PassesUnavailable,
  }),
  // The verified session suffices: the account section's recheck refuses a
  // pending deletion under the lock, as the website's cancellation does.
  Rpc.make("Passes.cancelUnlimitedAutoRenewal", {
    payload: PassOrderRequest,
    success: UnlimitedAutoRenewalCancellation,
    error: AccountAccessRefused,
  })
)
  .middleware(CallerContext)
  .merge(HostGuardedPassesRpcs) {}
