import { Schema } from "effect";
import { positiveMoneyCodec } from "../../shared/money/money";
import {
  officeReservationDayCountSchema,
  workspaceOfficeProductIdentitySchema,
} from "../reservation/office-reservation";
import {
  checkoutSummaryDiscountSchema,
  checkoutSummaryProductItemBaseSchema,
  checkoutSummaryProductKeyFilter,
} from "./checkout-summary-product-item";

const officeCheckoutSummaryProductItemBaseSchema = Schema.Struct({
  ...checkoutSummaryProductItemBaseSchema.fields,
  product: workspaceOfficeProductIdentitySchema,
  dayCount: officeReservationDayCountSchema,
  seats: workspaceOfficeProductIdentitySchema.fields.seats,
  accessAmount: positiveMoneyCodec,
  seatAmount: positiveMoneyCodec,
  seatsAmount: positiveMoneyCodec,
  /** The office access price for one day, as `accessAmount` counts it. */
  dailyAccessRate: Schema.optionalKey(positiveMoneyCodec),
  /** One seat's price for one day, as `seatAmount` counts it. */
  dailySeatRate: Schema.optionalKey(positiveMoneyCodec),
});

const officeProductDetailsFilter = Schema.makeFilter(
  (item: typeof officeCheckoutSummaryProductItemBaseSchema.Type) =>
    (item.product.seats === item.seats &&
      item.product.dayCount === item.dayCount) || {
      path: ["product"],
      issue: "office product identity must match its seat and day counts",
    }
);

export const officeCheckoutSummaryProductItemSchema = Schema.Struct({
  ...officeCheckoutSummaryProductItemBaseSchema.fields,
  originalAmount: Schema.optionalKey(Schema.Never),
  discounts: Schema.optionalKey(Schema.Never),
}).check(checkoutSummaryProductKeyFilter, officeProductDetailsFilter);

export const officeCheckoutSummaryDiscountedProductItemSchema = Schema.Struct({
  ...officeCheckoutSummaryProductItemBaseSchema.fields,
  originalAmount: positiveMoneyCodec,
  discounts: Schema.NonEmptyArray(checkoutSummaryDiscountSchema),
}).check(checkoutSummaryProductKeyFilter, officeProductDetailsFilter);
