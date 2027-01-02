import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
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

const Money = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.String,
});

const Product = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.Literals([
      "basic",
      "plus",
      "profi",
      "open-space",
      "reserved-desk",
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("meeting-room"),
    duration: Schema.Union([
      Schema.Struct({ unit: Schema.Literal("day"), amount: Schema.Literal(1) }),
      Schema.Struct({
        unit: Schema.Literal("hour"),
        amount: Schema.Literals([1, 4]),
      }),
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("office"),
    seats: Schema.Int,
    dayCount: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("table"),
    seats: Schema.Int,
    durationMinutes: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: passTier,
    size: Schema.Literals([5, 10]),
  }),
  Schema.Struct({ kind: Schema.Literal("unlimited"), tier: passTier }),
]);

const Discount = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  staffLabel: Schema.optionalKey(Schema.String),
  adjustment: DiscountAdjustment,
  expiresAt: Schema.optionalKey(Schema.String),
  countdownStartsAt: Schema.optionalKey(Schema.String),
});

const AppliedDiscount = Schema.Struct({
  discount: Discount,
  subtotalBefore: Money,
  amount: Money,
  subtotalAfter: Money,
});

const DiscountQuote = Schema.Struct({
  product: Product,
  discountableSubtotal: Money,
  discounts: Schema.Array(AppliedDiscount),
  totalDiscount: Money,
  discountedSubtotal: Money,
});

export const ReservationAdvertisement = Schema.Struct({
  product: Product,
  discountableSubtotal: Money,
  lastServiceDate: date,
  calendarSource: Schema.NullOr(CalendarDiscountSource),
  bookedAt: Schema.String,
});

export const ReservationPromotionPreview = Schema.Struct({
  baseQuote: DiscountQuote,
  firstServiceDate: date,
  submittedCode: Schema.String,
});

/**
 * What a page asks prices for. The API decodes each reservation with its
 * family's own strict schema before pricing it.
 */
export const ReservationAdvertisedPriceRequests = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      locale: Schema.Literals(supportedLocales),
      submittedCode: Schema.optionalKey(Schema.NonEmptyString),
      reservation: Schema.JsonObject,
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});

/** One answer per request, in its order; null when that price is unavailable. */
const AdvertisedPrices = Schema.Array(
  Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["cowork", "meeting-room", "office", "table"]),
      advertisedPriceToken: Schema.NonEmptyString,
      quote: Schema.JsonObject,
      summary: Schema.JsonObject,
    })
  )
);

export class ReservationPricingUnavailable extends Schema.TaggedError<ReservationPricingUnavailable>()(
  "ReservationPricingUnavailable",
  {}
) {}

/** Verifies the host before `CallerContext` reads a session. */
export class RequireReservationPricingHost extends RpcMiddleware.Service<RequireReservationPricingHost>()(
  "@deskohub/workspace-rpc/RequireReservationPricingHost",
  { error: ReservationPricingUnavailable }
) {}

// The last middleware runs first, before CallerContext reads a session.
const HostGuardedPricingRpcs = RpcGroup.make(
  Rpc.make("ReservationPricing.advertisedPrices", {
    payload: ReservationAdvertisedPriceRequests,
    success: AdvertisedPrices,
    error: ReservationPricingUnavailable,
  })
)
  .middleware(CallerContext)
  .middleware(RequireReservationPricingHost);

export class ReservationPricingRpcs extends RpcGroup.make(
  Rpc.make("ReservationPricing.advertisement", {
    payload: ReservationAdvertisement,
    success: Schema.Struct({ quote: DiscountQuote, complete: Schema.Boolean }),
    error: ReservationPricingUnavailable,
  }),
  Rpc.make("ReservationPricing.previewCode", {
    payload: ReservationPromotionPreview,
    success: Schema.NullOr(
      Schema.Struct({ quote: DiscountQuote, application: AppliedDiscount })
    ),
    error: ReservationPricingUnavailable,
  }),
  Rpc.make("ReservationPricing.calendarSales", {
    payload: Schema.Struct({ bookingDate: date }),
    success: Schema.Struct({
      sales: Schema.Array(CalendarSale),
      complete: Schema.Boolean,
    }),
    error: ReservationPricingUnavailable,
  }),
  Rpc.make("ReservationPricing.calendarDefinitions", {
    payload: Schema.Struct({ ids: Schema.Array(Schema.NonEmptyString) }),
    success: Schema.Struct({
      definitions: Schema.Array(DiscountDefinition),
      complete: Schema.Boolean,
    }),
    error: ReservationPricingUnavailable,
  }),
  Rpc.make("ReservationPricing.calendarDiscounts", {
    payload: Schema.Struct({ bookingDate: date }),
    success: CalendarDiscountSource,
    error: ReservationPricingUnavailable,
  })
)
  .middleware(CallerContext)
  .merge(HostGuardedPricingRpcs) {}
