import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

const PayStateToken = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){3}$/)
).pipe(Schema.brand("PayStateToken"));

export const OpenPayStateRequest = Schema.Struct({
  payState: PayStateToken,
  reservationKind: Schema.optionalKey(
    Schema.Literals(["cowork", "meeting-room", "office", "table"])
  ),
});

export class PayStateRejected extends Schema.TaggedError<PayStateRejected>()(
  "PayStateRejected",
  {}
) {}

const discountCodeFields = {
  payStateToken: Schema.NonEmptyString,
  release: Schema.Struct({
    calendarSales: Schema.Boolean,
    customerDiscounts: Schema.Boolean,
    discountCodes: Schema.Boolean,
    referrals: Schema.Boolean,
  }),
};

export const ApplyCheckoutDiscountCodeRequest = Schema.Struct({
  ...discountCodeFields,
  submittedCode: Schema.String,
});

export const ClearCheckoutDiscountCodeRequest =
  Schema.Struct(discountCodeFields);

export const PreparePayStateRequest = Schema.Struct({
  submission: Schema.JsonObject,
  release: Schema.Struct({
    ...discountCodeFields.release.fields,
    coworkPasses: Schema.Boolean,
    office: Schema.Boolean,
    teamTable: Schema.Boolean,
    overnight: Schema.Boolean,
  }),
  referralCode: Schema.optionalKey(Schema.String),
  analyticsConsent: Schema.optionalKey(
    Schema.Struct({
      decision: Schema.Literals(["grant", "withdraw"]),
      locale: Schema.Literals(supportedLocales),
      decidedAt: Schema.optionalKey(Schema.String),
      documentHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    })
  ),
  marketingDocumentHash: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
  ),
});

const PaymentPageReopening = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("opened"),
    providerRedirectUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({ state: Schema.Literal("not_found") }),
  Schema.Struct({
    state: Schema.Literal("closed"),
    reason: Schema.Literals([
      "paid",
      "late_payment",
      "released",
      "no_active_attempt",
      "window_elapsed",
    ]),
  }),
]);

export class CheckoutRpcs extends RpcGroup.make(
  Rpc.make("Checkout.reopenPaymentPage", {
    payload: Schema.Struct({
      orderId: Schema.NonEmptyString,
      mockPayments: Schema.optionalKey(Schema.Literal(true)),
    }),
    success: Mutation(PaymentPageReopening),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.preparePayState", {
    payload: PreparePayStateRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.openPayState", {
    payload: OpenPayStateRequest,
    success: Schema.JsonObject,
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.reissuePayState", {
    payload: OpenPayStateRequest,
    success: Mutation(Schema.Struct({ payUrl: Schema.NonEmptyString })),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.applyDiscountCode", {
    payload: ApplyCheckoutDiscountCodeRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.clearDiscountCode", {
    payload: ClearCheckoutDiscountCodeRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  })
).middleware(CallerContext) {}
