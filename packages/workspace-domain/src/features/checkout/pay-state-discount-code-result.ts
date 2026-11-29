import { Schema } from "effect";
import { checkoutUnavailableReasonSchema } from "./checkout-unavailable-reason";

const freshPayState = Schema.Struct({
  freshPayUrl: Schema.String,
  freshPayStateToken: Schema.String,
  expiresAt: Schema.String,
});

const noFreshPayState = Schema.Struct({
  freshPayUrl: Schema.optional(Schema.Undefined),
  freshPayStateToken: Schema.optional(Schema.Undefined),
  expiresAt: Schema.optional(Schema.Undefined),
});

const checkoutUnavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.Literal("checkout"),
  checkoutReason: Schema.Union([
    checkoutUnavailableReasonSchema,
    Schema.Literal("payment_in_progress"),
  ]),
});

const changeUnavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.Literals(["provider", "price_review_pending"]),
});

const applyUnavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.Literals(["code", "code_already_applied"]),
});

const referralRejected = Schema.Struct({
  status: Schema.Literals(["already_attributed", "ineligible"]),
});

export const applyDiscountCodeResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literals([
      "applied",
      "accepted",
      "already_accepted",
      "pricing_changed",
    ]),
    ...freshPayState.fields,
  }),
  Schema.Struct({ ...checkoutUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...applyUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...referralRejected.fields, ...freshPayState.fields }),
  Schema.Struct({ ...checkoutUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...applyUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...referralRejected.fields, ...noFreshPayState.fields }),
]);

export const clearDiscountCodeResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["cleared", "unchanged"]),
    ...freshPayState.fields,
  }),
  Schema.Struct({ ...checkoutUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...noFreshPayState.fields }),
]);

export type ApplyDiscountCodeResult = typeof applyDiscountCodeResultSchema.Type;
export type ClearDiscountCodeResult = typeof clearDiscountCodeResultSchema.Type;
