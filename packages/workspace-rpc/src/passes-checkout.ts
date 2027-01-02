import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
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
const handoffToken = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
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
 */
const PassCheckoutTerms = Schema.Array(
  Schema.Struct({
    locale,
    termsAndConditions: paymentDocument,
    operatingRules: paymentDocument,
  })
);

/** The buyer's profile as the checkout encoded it, read in this phone region. */
const BuyerProfile = Schema.Struct({
  phoneRegion: Schema.NonEmptyString,
  profile: Schema.JsonObject,
});

const BeginEntryPackCheckoutRequest = Schema.Struct({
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
  terms: PassCheckoutTerms,
  orderId,
  productKind,
  displayedPriceFingerprint: sha256,
  submittedCode: Schema.optionalKey(promotionCode),
  rememberedReferralCode: Schema.optionalKey(promotionCode),
});

const PayPassCheckoutRequest = Schema.Struct({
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
 * The backend sends payment analytics and queue messages, and delivers paid
 * passes, itself. `fulfillments` names the passes a step found paid for the
 * website releases that deliver them too. Remove both fields once no supported
 * release reads them.
 */
const PassPaymentEffects = {
  analytics: Schema.Array(PaymentAnalytics),
  fulfillments: Schema.Array(orderId),
};

/**
 * One read behind a pass purchase page. The caller's session names the buyer,
 * so a request carries only what the page's link does.
 */
export const PassPageRequest = Schema.Union([
  /** The language an order was issued in, which only its buyer reads. */
  Schema.Struct({
    kind: Schema.Literal("order-locale"),
    orderId,
    product: productKind,
  }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    order: Schema.optionalKey(
      Schema.Struct({ orderId, step: Schema.Literals(["details", "pay"]) })
    ),
    handoffToken: Schema.optionalKey(handoffToken),
    /**
     * Who the payment step asks about an earlier payment. Without it the host
     * asks its own provider.
     */
    provider: Schema.optionalKey(Schema.Literals(["nexi", "mock", "fallback"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    handoffToken: Schema.optionalKey(handoffToken),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited-continuation"),
    orderId,
    mode: Schema.Literals(["draft", "submitted", "payment"]),
    /** The website's documents decide whether a renewal can be disclosed. */
    terms: PassCheckoutTerms,
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited-renewal"),
    passId: orderId,
    resumePending: Schema.Boolean,
  }),
]);

const PassPageBuyer = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("signed-out") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
  Schema.Struct({
    kind: Schema.Literal("profile-required"),
    email: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("linked"),
    name: Schema.String,
    email: Schema.String,
  }),
]);

const EntryPackSelection = Schema.Struct({
  kind: Schema.Literal("entry-pack"),
  tier: passTier,
  size: Schema.Literals([5, 10]),
});

/** A sealed checkout link, without the account and referral it seals. */
const PassPageHandoff = Schema.Struct({
  orderId,
  product: Schema.Union([
    EntryPackSelection,
    Schema.Struct({
      kind: Schema.Literal("unlimited"),
      selection: UnlimitedSelection,
    }),
  ]),
  holderEmail: Schema.optionalKey(Schema.NonEmptyString),
  predecessorOrderIds: Schema.optionalKey(Schema.Array(orderId)),
  statusPath: Schema.optionalKey(Schema.NonEmptyString),
});

const entryPackPayment = {
  locale,
  product: EntryPackSelection,
  /** The billing the buyer chose, in its domain JSON encoding. */
  billing: Schema.JsonObject,
  price: Price,
  validFrom: plainDate,
  validUntil: plainDate,
  holderEmail: Schema.optionalKey(Schema.NonEmptyString),
};

const EntryPackDraft = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("missing") }),
  Schema.Struct({ kind: Schema.Literal("expired") }),
  Schema.Struct({
    kind: Schema.Literal("status"),
    locale: Schema.optionalKey(locale),
  }),
  Schema.Struct({
    kind: Schema.Literal("draft"),
    locale,
    product: EntryPackSelection,
    validUntil: plainDate,
    holderEmail: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({ kind: Schema.Literal("ready"), ...entryPackPayment }),
  Schema.Struct({
    kind: Schema.Literal("retry"),
    ...entryPackPayment,
    priorPaymentAttemptId: Schema.NonEmptyString,
  }),
]);

const unlimitedDraft = {
  locale,
  selection: UnlimitedSelection,
  renewsPassId: Schema.NullOr(orderId),
  holderEmail: Schema.optionalKey(Schema.NonEmptyString),
  autoRenew: Schema.optionalKey(Schema.Literal(true)),
};

const UnlimitedContinuation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("status"), locale }),
  Schema.Struct({ kind: Schema.Literal("details"), ...unlimitedDraft }),
  Schema.Struct({
    kind: Schema.Literal("pay"),
    ...unlimitedDraft,
    payment: Schema.Struct({
      /** The billing the buyer chose, in its domain JSON encoding. */
      billing: Schema.JsonObject,
      price: Price,
      earlyStartRequired: Schema.Boolean,
      renewal: Disclosure.fields.renewal,
      priorPaymentAttemptId: Schema.optionalKey(Schema.NonEmptyString),
      validFrom: plainDate,
      lastUsableDate: plainDate,
    }),
  }),
]);

const UnlimitedRenewal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("in-progress") }),
  Schema.Struct({
    kind: Schema.Literal("open"),
    selection: UnlimitedSelection,
    pendingOrderId: Schema.optionalKey(orderId),
  }),
]);

/** A page read's answer, of its request's kind. An absent part isn't the buyer's. */
const PassPage = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("order-locale"),
    locale: Schema.optionalKey(locale),
  }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    buyer: PassPageBuyer,
    handoff: Schema.optionalKey(PassPageHandoff),
    draft: Schema.optionalKey(EntryPackDraft),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    buyer: PassPageBuyer,
    handoff: Schema.optionalKey(PassPageHandoff),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited-continuation"),
    continuation: Schema.optionalKey(UnlimitedContinuation),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited-renewal"),
    renewal: Schema.optionalKey(UnlimitedRenewal),
  }),
]);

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
  readPage: PassPage,
};

export const PassCheckoutRequests = {
  beginEntryPack: BeginEntryPackCheckoutRequest,
  beginUnlimited: BeginUnlimitedCheckoutRequest,
  reprice: RepricePassCheckoutRequest,
  pay: PayPassCheckoutRequest,
  readPage: PassPageRequest,
};

/** Verifies the host before `CallerContext` reads a session. */
export class RequirePassPageHost extends RpcMiddleware.Service<RequirePassPageHost>()(
  "@deskohub/workspace-rpc/RequirePassPageHost",
  { error: PassCheckoutRefused }
) {}

// The last middleware runs first, before CallerContext reads a session.
const HostGuardedPassCheckoutRpcs = RpcGroup.make(
  // A signed-out visitor may ask.
  Rpc.make("PassesCheckout.readPage", {
    payload: PassPageRequest,
    success: Mutation(PassPage),
    error: PassCheckoutRefused,
  })
)
  .middleware(CallerContext)
  .middleware(RequirePassPageHost);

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
      includeRecordedWithdrawal: Schema.optionalKey(Schema.Literal(true)),
    }),
    success: Mutation(
      Schema.Struct({
        status: PassPurchaseStatus,
        recordedRefund: Schema.optionalKey(Money),
        ...PassPaymentEffects,
      })
    ),
    error: PassCheckoutRefused,
  })
)
  .middleware(CallerContext)
  .merge(HostGuardedPassCheckoutRpcs) {}
