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

const alreadyAttributed = { status: Schema.Literal("already_attributed") };
const ineligible = { status: Schema.Literal("ineligible") };
const replacement = <Status extends string>(status: Status) =>
  Schema.Struct({
    status: Schema.Literal(status),
    ...freshPayState.fields,
  });

export const applyDiscountCodeResultSchema = Schema.Union([
  replacement("applied"),
  replacement("accepted"),
  replacement("already_accepted"),
  replacement("pricing_changed"),
  Schema.Struct({ ...checkoutUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...applyUnavailable.fields, ...freshPayState.fields }),
  Schema.Struct({ ...alreadyAttributed, ...freshPayState.fields }),
  Schema.Struct({ ...ineligible, ...freshPayState.fields }),
  Schema.Struct({ ...checkoutUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...applyUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...alreadyAttributed, ...noFreshPayState.fields }),
  Schema.Struct({ ...ineligible, ...noFreshPayState.fields }),
]);

export const clearDiscountCodeResultSchema = Schema.Union([
  replacement("cleared"),
  replacement("unchanged"),
  Schema.Struct({ ...checkoutUnavailable.fields, ...noFreshPayState.fields }),
  Schema.Struct({ ...changeUnavailable.fields, ...noFreshPayState.fields }),
]);

export type ApplyDiscountCodeResult = typeof applyDiscountCodeResultSchema.Type;
export type ClearDiscountCodeResult = typeof clearDiscountCodeResultSchema.Type;
