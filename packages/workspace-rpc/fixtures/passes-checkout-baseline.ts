// The deployed PassesCheckout contract, read with the baseline Effect version
// even when the main workspace upgrades Effect.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const error = Schema.TaggedStruct("PassCheckoutRefused", {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });

const orderId = Schema.String.check(Schema.isUUID());
const plainDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const locale = Schema.Literals([
  "en-US",
  "cs-CZ",
  "de-DE",
  "uk-UA",
  "sk-SK",
  "vi-VN",
  "hi-IN",
]);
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
 */
const PassCheckoutTerms = Schema.Array(
  Schema.Struct({
    locale,
    termsAndConditions: paymentDocument,
    operatingRules: paymentDocument,
    unlimitedAutoRenewalOffered: Schema.Boolean,
  })
);

const release = Schema.Struct({
  coworkPasses: Schema.Boolean,
  calendarSales: Schema.Boolean,
  customerDiscounts: Schema.Boolean,
  discountCodes: Schema.Boolean,
  referrals: Schema.Boolean,
});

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
  }),
  Schema.Struct({
    status: Schema.Literal("pending"),
    ...passDetails,
    paymentPage: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);

const paymentAnalyticsAttempt = Schema.Struct({
  id: Schema.NonEmptyString,
  workspaceReservationId: Schema.NullOr(Schema.NonEmptyString),
  provider: Schema.Literals(["nexi", "mock", "internal", "fio"]),
  amount: Schema.Struct({
    value: Schema.Int,
    exponent: Schema.Int,
    currency: Schema.NonEmptyString,
  }),
});
const PaymentAnalytics = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["started", "completed"]),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("failed"),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
    failureReason: Schema.TemplateLiteral([
      Schema.Literals(["nexi", "mock"]),
      "_",
      Schema.String,
    ]),
  }),
]);
const CheckoutQueuePublication = Schema.Struct({
  topic: Schema.Literals([
    "workspace-paid-fulfillment",
    "workspace-fio-account-poll",
    "workspace-late-payment-recovery",
  ]),
  message: Schema.JsonObject,
  options: Schema.Struct({
    idempotencyKey: Schema.NonEmptyString,
    delaySeconds: Schema.optionalKey(Schema.Number),
    retentionSeconds: Schema.optionalKey(Schema.Number),
  }),
});
const PassPaymentEffects = {
  analytics: Schema.Array(PaymentAnalytics),
  publications: Schema.Array(CheckoutQueuePublication),
  fulfillments: Schema.Array(orderId),
};
const schemasByTag: Readonly<
  Record<
    string,
    {
      readonly request: Schema.Top & { readonly DecodingServices: never };
      readonly success: Schema.Top & { readonly DecodingServices: never };
    }
  >
> = {
  "PassesCheckout.beginEntryPack": {
    request: BeginEntryPackCheckoutRequest,
    success: mutation(
      Schema.Struct({ checkout: BeginEntryPackCheckoutResult })
    ),
  },
  "PassesCheckout.beginUnlimited": {
    request: BeginUnlimitedCheckoutRequest,
    success: mutation(
      Schema.Struct({ checkout: BeginUnlimitedCheckoutResult })
    ),
  },
  "PassesCheckout.reprice": {
    request: RepricePassCheckoutRequest,
    success: mutation(Schema.Struct({ checkout: RepricePassCheckoutResult })),
  },
  "PassesCheckout.pay": {
    request: PayPassCheckoutRequest,
    success: mutation(
      Schema.Struct({ checkout: PayPassCheckoutResult, ...PassPaymentEffects })
    ),
  },
  "PassesCheckout.refreshPurchaseStatus": {
    request: Schema.Struct({
      orderId,
      viewer: Schema.Literals(["buyer", "site"]),
      provider: Schema.Literals(["nexi", "mock", "fallback"]),
    }),
    success: mutation(
      Schema.Struct({ status: PassPurchaseStatus, ...PassPaymentEffects })
    ),
  },
};

export const readPassesCheckoutBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasByTag[tag];
      if (!schemas) throw new Error(`No pass checkout baseline for ${tag}`);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return decode(error)(bytes);
        case "invalid-caller":
          return decode(InvalidCaller)(bytes);
        case "request-frame":
        case "exit-frame": {
          const parser = makeUnsafe();
          const midpoint = Math.floor(bytes.length / 2);
          const frames = [
            ...parser.decode(bytes.subarray(0, midpoint)),
            ...parser.decode(bytes.subarray(midpoint)),
          ];
          if (frames.length !== 1)
            throw new Error("Expected one baseline frame");
          const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
            frames[0]
          );
          if (message._tag === "Request") {
            return {
              ...message,
              payload: decode(schemas.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
