import { Schema } from "effect";
import { positiveMoneyCodec } from "../../shared/money/money";
import { workspaceCoworkProductIdentitySchema } from "../reservation/cowork-reservation-product";
import {
  checkoutSummaryDiscountSchema,
  checkoutSummaryProductItemBaseSchema,
  checkoutSummaryProductKeyFilter,
} from "./checkout-summary-product-item";

const coworkCheckoutSummaryProductItemBaseSchema = Schema.Struct({
  ...checkoutSummaryProductItemBaseSchema.fields,
  product: workspaceCoworkProductIdentitySchema,
});

export const coworkCheckoutSummaryProductItemSchema = Schema.Struct({
  ...coworkCheckoutSummaryProductItemBaseSchema.fields,
  originalAmount: Schema.optionalKey(Schema.Never),
  discounts: Schema.optionalKey(Schema.Never),
}).check(checkoutSummaryProductKeyFilter);

export const coworkCheckoutSummaryDiscountedProductItemSchema = Schema.Struct({
  ...coworkCheckoutSummaryProductItemBaseSchema.fields,
  originalAmount: positiveMoneyCodec,
  discounts: Schema.NonEmptyArray(checkoutSummaryDiscountSchema),
}).check(checkoutSummaryProductKeyFilter);
