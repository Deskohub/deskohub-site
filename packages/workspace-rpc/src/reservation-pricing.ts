import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

const date = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const passTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const ProductTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(["open-space", "reserved-desk"])),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: Schema.optionalKey(passTier),
    size: Schema.optionalKey(Schema.Literals([5, 10])),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    tier: Schema.optionalKey(passTier),
  }),
]);

const DiscountAdjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("fixed"),
    amount: Schema.Struct({
      value: Schema.Int,
      exponent: Schema.Int,
      currency: Schema.String,
    }),
  }),
]);

const DiscountDefinition = Schema.Struct({
  id: Schema.NonEmptyString,
  labels: Schema.Struct({ "cs-CZ": Schema.String, "en-US": Schema.String }),
  adjustment: DiscountAdjustment,
  products: Schema.Array(ProductTarget),
});

const CalendarSale = Schema.Struct({
  calendarId: Schema.NonEmptyString,
  eventReference: Schema.NonEmptyString,
  occurrenceReference: Schema.NonEmptyString,
  occurrenceDate: date,
  discountId: Schema.NonEmptyString,
  startsAt: Schema.String,
  expiresAt: Schema.String,
  countdownStartsAt: Schema.String,
  lastDay: date,
});

const CalendarDiscountSource = Schema.Struct({
  complete: Schema.Boolean,
  sales: Schema.Array(
    Schema.Struct({
      sale: CalendarSale,
      definition: DiscountDefinition,
    })
  ),
});

export class ReservationPricingUnavailable extends Schema.TaggedError<ReservationPricingUnavailable>()(
  "ReservationPricingUnavailable",
  {}
) {}

export class ReservationPricingRpcs extends RpcGroup.make(
  Rpc.make("ReservationPricing.calendarDiscounts", {
    payload: Schema.Struct({ bookingDate: date }),
    success: CalendarDiscountSource,
    error: ReservationPricingUnavailable,
  })
).middleware(CallerContext) {}
