import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";
import { PaymentAnalytics } from "./checkout";

const orderId = Schema.String.check(Schema.isUUID());
const plainDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const locale = Schema.Literals(supportedLocales);
const passTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const productKind = Schema.Literals(["entry-pack", "unlimited"]);
const promotionCode = Schema.String.check(Schema.isMaxLength(160));

const Money = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.NonEmptyString,
});

const UnlimitedSelection = Schema.Union([
  Schema.Struct({
    startDate: plainDate,
    tier: Schema.Literal("open-space"),
    coffee: Schema.Boolean,
  }),
  Schema.Struct({
    startDate: plainDate,
    tier: Schema.Literal("reserved-desk"),
  }),
  Schema.Struct({
    startDate: plainDate,
    tier: Schema.Literal("reserved-desk-workstation"),
    monitorOption: Schema.Literals([
      "2x27-qhd",
      "2x32-qhd",
      "2x27-4k",
      "2x32-4k",
    ]),
  }),
]);

const paymentDocument = Schema.Struct({
  path: Schema.NonEmptyString,
  hash: sha256,
});

/**
 * The current payment-submit documents in each language. A pass purchase
 * accepts them in its own language, which only the backend reads.
 * `unlimitedAutoRenewalOffered` is ignored: the backend decides that release
 * itself, and older websites still send it.
 */
const PassCheckoutTerms = Schema.Array(
  Schema.Struct({
    locale,
    termsAndConditions: paymentDocument,
    operatingRules: paymentDocument,
    unlimitedAutoRenewalOffered: Schema.optionalKey(Schema.Boolean),
  })
);

/**
 * The backend decides its release switches itself and ignores these answers,
 * which websites from before that still send.
 */
const release = Schema.optionalKey(
  Schema.Struct({
    coworkPasses: Schema.Boolean,
    calendarSales: Schema.Boolean,
    customerDiscounts: Schema.Boolean,
    discountCodes: Schema.Boolean,
    referrals: Schema.Boolean,
  })
);

/** The buyer's profile as the checkout encoded it, read in this phone region. */
const BuyerProfile = Schema.Struct({
  phoneRegion: Schema.NonEmptyString,
  profile: Schema.JsonObject,
});

const BeginEntryPackCheckoutRequest = Schema.Struct({
  release,
  terms: PassCheckoutTerms,
  orderId,
  locale,
  product: Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: passTier,
    size: Schema.Literals([5, 10]),
  }),
  buyerEmail: Schema.NonEmptyString,
  holderEmail: Schema.optionalKey(Schema.NonEmptyString),
  buyerProfile: Schema.optionalKey(BuyerProfile),
  handoffToken: Schema.optionalKey(Schema.NonEmptyString),
  rememberedReferralCode: Schema.optionalKey(promotionCode),
  /** The buyer's order this one replaces, whose discount code it takes over. */
  discountCodeOrderId: Schema.optionalKey(orderId),
});

const BeginUnlimitedCheckoutRequest = Schema.Struct({
  release,
  terms: PassCheckoutTerms,
  orderId,
  locale,
  selection: UnlimitedSelection,
  buyerEmail: Schema.NonEmptyString,
  holderEmail: Schema.optionalKey(Schema.NonEmptyString),
  recipientName: Schema.optionalKey(Schema.NonEmptyString),
  buyerProfile: Schema.optionalKey(BuyerProfile),
  renewsPassId: Schema.optionalKey(orderId),
  autoRenew: Schema.optionalKey(Schema.Literal(true)),
  supersedeOrderId: Schema.optionalKey(orderId),
  supersedeOrderIds: Schema.optionalKey(Schema.Array(orderId)),
  legacyPredecessorOrderIds: Schema.optionalKey(Schema.Array(orderId)),
  handoffToken: Schema.optionalKey(Schema.NonEmptyString),
  rememberedReferralCode: Schema.optionalKey(promotionCode),
  discountCodeOrderId: Schema.optionalKey(orderId),
});

const RepricePassCheckoutRequest = Schema.Struct({
  release,
  terms: PassCheckoutTerms,
  orderId,
  productKind,
  displayedPriceFingerprint: sha256,
  submittedCode: Schema.optionalKey(promotionCode),
  rememberedReferralCode: Schema.optionalKey(promotionCode),
});

const PayPassCheckoutRequest = Schema.Struct({
  release,
  terms: PassCheckoutTerms,
  provider: Schema.Literals(["nexi", "mock", "fallback"]),
  orderId,
  productKind,
  accepted: Schema.Boolean,
  acceptedDocuments: Schema.Array(
    Schema.Struct({ key: Schema.String, hash: Schema.String })
  ),
  unlimitedEarlyStartAccepted: Schema.optionalKey(Schema.Boolean),
  priorPaymentAttemptId: Schema.optionalKey(Schema.NonEmptyString),
  submittedCode: Schema.optionalKey(promotionCode),
  /** The billing the buyer chose, in its domain JSON encoding. */
  billing: Schema.optionalKey(Schema.JsonObject),
  displayedPriceFingerprint: Schema.optionalKey(sha256),
  renewalAuthorization: Schema.optionalKey(
    Schema.Struct({
      amount: Money,
      nextRenewalOn: plainDate,
      termsHash: sha256,
    })
  ),
});

const Price = Schema.Struct({
  fingerprint: Schema.String,
  subtotal: Money,
  total: Money,
  coffeePrice: Schema.optionalKey(Money),
  appliedDiscountCode: Schema.optionalKey(Schema.String),
  unappliedDiscountCode: Schema.optionalKey(
    Schema.Struct({
      code: Schema.String,
      reason: Schema.Literals(["not-checked", "unavailable"]),
    })
  ),
  discounts: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String, amount: Money })
  ),
});

/** What a payment disclosure shows; the website words it in `locale`. */
const Disclosure = Schema.Struct({
  locale,
  earlyStartRequired: Schema.Boolean,
  renewal: Schema.optionalKey(
    Schema.Struct({
      amount: Money,
      nextRenewalOn: plainDate,
      termsHash: sha256,
      termsPath: Schema.NonEmptyString,
    })
  ),
});

const purchaseErrorReason = Schema.Literals([
  "unavailable",
  "buyer-profile-required",
  "holder-unavailable",
  "purchase-conflict",
  "consent-required",
  "terms-changed",
  "quote-expired",
  "payment-in-progress",
  "holds-unavailable",
  "billing-changed",
  "overlapping-pass",
  "renewal-unavailable",
  "draft-changed",
]);

const Refusal = [
  Schema.Struct({
    status: Schema.Literal("terms_changed"),
    disclosure: Disclosure,
  }),
  Schema.Struct({
    status: Schema.Literal("purchase_error"),
    reason: purchaseErrorReason,
    /** The buyer's newer Unlimited purchase ended this one. */
    replacedByNewerPurchase: Schema.optionalKey(Schema.Literal(true)),
    /** The payment page couldn't be opened; paying again asks for it anew. */
    paymentPageUnavailable: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ status: Schema.Literal("signed_out") }),
] as const;

const StatusRedirect = Schema.Struct({
  status: Schema.Literal("status"),
  statusPath: Schema.NonEmptyString,
});

const BeginEntryPackCheckoutResult = Schema.Union([
  ...Refusal,
  StatusRedirect,
  Schema.Struct({
    status: Schema.Literal("ready"),
    product: Schema.Struct({
      kind: Schema.Literal("entry-pack"),
      tier: passTier,
      size: Schema.Literals([5, 10]),
    }),
    price: Price,
    validFrom: plainDate,
    lastUsableDate: plainDate,
    disclosure: Disclosure,
  }),
]);

const UnlimitedHandoff = Schema.Struct({
  token: Schema.NonEmptyString,
  orderId,
  predecessorOrderIds: Schema.Array(orderId),
});

const retired = { retiredPredecessorOrderIds: Schema.Array(orderId) };

const optionalRetired = {
  retiredPredecessorOrderIds: Schema.optionalKey(Schema.Array(orderId)),
};

const BeginUnlimitedCheckoutResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("handoff_updated"),
    handoff: UnlimitedHandoff,
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    selection: UnlimitedSelection,
    autoRenew: Schema.optionalKey(Schema.Literal(true)),
    price: Price,
    validFrom: plainDate,
    lastUsableDate: plainDate,
    disclosure: Disclosure,
    ...retired,
  }),
  Schema.Struct({
    status: Schema.Literals(["capacity_unavailable", "draft_voided"]),
    blockingDates: Schema.Array(plainDate),
    handoff: Schema.optionalKey(UnlimitedHandoff),
    ...retired,
  }),
  Schema.Struct({
    status: Schema.Literal("terms_changed"),
    disclosure: Disclosure,
    ...optionalRetired,
  }),
  Schema.Struct({
    status: Schema.Literal("purchase_error"),
    reason: purchaseErrorReason,
    ...optionalRetired,
  }),
  Schema.Struct({ status: Schema.Literal("signed_out"), ...optionalRetired }),
  Schema.Struct({ ...StatusRedirect.fields, ...optionalRetired }),
]);

const RepricePassCheckoutResult = Schema.Union([
  ...Refusal,
  Schema.Struct({
    status: Schema.Literals(["ready", "pricing_changed"]),
    price: Price,
  }),
  Schema.Struct({ status: Schema.Literal("code_unavailable") }),
]);

const PayPassCheckoutResult = Schema.Union([
  ...Refusal,
  Schema.Struct({ status: Schema.Literal("pricing_changed"), price: Price }),
  Schema.Struct({
    status: Schema.Literals(["paid", "pending"]),
    statusUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("hosted"),
    statusUrl: Schema.NonEmptyString,
    redirectUrl: Schema.NonEmptyString,
  }),
]);

const passDetails = {
  orderId,
  tier: passTier,
  entryCount: Schema.NullOr(Schema.Literals([5, 10])),
};

// A binary union tells members apart by one literal each, so each status
// is its own member.
const ended = <Status extends "cancelled" | "expired" | "failed">(
  status: Status
) =>
  Schema.Struct({
    status: Schema.Literal(status),
    ...passDetails,
    /** The declined order can still be paid with another card at the provider. */
    paymentPageOpen: Schema.optionalKey(Schema.Literal(true)),
    retryPath: Schema.optionalKey(Schema.NonEmptyString),
    priorPaymentAttemptId: Schema.optionalKey(Schema.NonEmptyString),
  });
const settled = <Status extends "refunded" | "checking" | "not_started">(
  status: Status
) => Schema.Struct({ status: Schema.Literal(status), ...passDetails });
const granted = <Status extends "granted" | "grant_cancelled">(
  status: Status
) =>
  Schema.Struct({
    status: Schema.Literal(status),
    ...passDetails,
    validFrom: plainDate,
    validUntil: plainDate,
    canOpenAccess: Schema.Boolean,
  });

/** A pass purchase's status as its status page shows it. */
const PassPurchaseStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("sign_in") }),
  Schema.Struct({ status: Schema.Literal("not_found") }),
  ended("cancelled"),
  ended("expired"),
  ended("failed"),
  settled("refunded"),
  settled("checking"),
  settled("not_started"),
  Schema.Struct({
    status: Schema.Literal("partially_refunded"),
    ...passDetails,
    refunded: Money,
    refundPending: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("refund_required"),
    ...passDetails,
    lateCapture: Schema.Boolean,
  }),
  granted("granted"),
  granted("grant_cancelled"),
  Schema.Struct({
    status: Schema.Literal("paid"),
    ...passDetails,
    paidAt: Schema.NonEmptyString,
    validFrom: plainDate,
    validUntil: plainDate,
    /** A pass bought for someone else, with its invitation's progress. */
    gift: Schema.optionalKey(
      Schema.Struct({
        invitation: Schema.Literals(["not_sent", "pending", "sent", "failed"]),
        claimed: Schema.Boolean,
        maskedHolderEmail: Schema.optionalKey(Schema.String),
      })
    ),
    /** Active automatic renewal schedule for a paid Unlimited pass bought for oneself. */
    autoRenewal: Schema.optionalKey(
      Schema.Struct({
        nextRenewalOn: plainDate,
        amount: Money,
      })
    ),
  }),
  Schema.Struct({
    status: Schema.Literal("pending"),
    ...passDetails,
    paymentPage: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);

/**
 * The website records payment analytics and delivers receipts, invoices
 * and gift invitations for paid passes. The backend publishes queue messages.
 */
const PassPaymentEffects = {
  analytics: Schema.Array(PaymentAnalytics),
  fulfillments: Schema.Array(orderId),
};

export class PassCheckoutRefused extends Schema.TaggedError<PassCheckoutRefused>()(
  "PassCheckoutRefused",
  {}
) {}

/** What each pass checkout step answers, for both of its transports. */
export const PassCheckoutResults = {
  beginEntryPack: BeginEntryPackCheckoutResult,
  beginUnlimited: BeginUnlimitedCheckoutResult,
  reprice: RepricePassCheckoutResult,
  pay: PayPassCheckoutResult,
  purchaseStatus: PassPurchaseStatus,
};

export const PassCheckoutRequests = {
  beginEntryPack: BeginEntryPackCheckoutRequest,
  beginUnlimited: BeginUnlimitedCheckoutRequest,
  reprice: RepricePassCheckoutRequest,
  pay: PayPassCheckoutRequest,
};

export class PassesCheckoutRpcs extends RpcGroup.make(
  Rpc.make("PassesCheckout.beginEntryPack", {
    payload: BeginEntryPackCheckoutRequest,
    success: Mutation(
      Schema.Struct({ checkout: BeginEntryPackCheckoutResult })
    ),
    error: PassCheckoutRefused,
  }).middleware(RequireCustomer),
  Rpc.make("PassesCheckout.beginUnlimited", {
    payload: BeginUnlimitedCheckoutRequest,
    success: Mutation(
      Schema.Struct({ checkout: BeginUnlimitedCheckoutResult })
    ),
    error: PassCheckoutRefused,
  }).middleware(RequireCustomer),
  Rpc.make("PassesCheckout.reprice", {
    payload: RepricePassCheckoutRequest,
    success: Mutation(Schema.Struct({ checkout: RepricePassCheckoutResult })),
    error: PassCheckoutRefused,
  }).middleware(RequireCustomer),
  Rpc.make("PassesCheckout.pay", {
    payload: PayPassCheckoutRequest,
    success: Mutation(
      Schema.Struct({ checkout: PayPassCheckoutResult, ...PassPaymentEffects })
    ),
    error: PassCheckoutRefused,
  }).middleware(RequireCustomer),
  Rpc.make("PassesCheckout.refreshPurchaseStatus", {
    payload: Schema.Struct({
      orderId,
      viewer: Schema.Literals(["buyer", "site"]),
      provider: Schema.Literals(["nexi", "mock", "fallback"]),
    }),
    success: Mutation(
      Schema.Struct({ status: PassPurchaseStatus, ...PassPaymentEffects })
    ),
    error: PassCheckoutRefused,
  })
).middleware(CallerContext) {}
