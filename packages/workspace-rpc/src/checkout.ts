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

export class CheckoutRpcs extends RpcGroup.make(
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
