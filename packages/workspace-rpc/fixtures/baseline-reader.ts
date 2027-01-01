// The initial deployed contract uses Effect 4.1.4. Keep its reader on the
// baseline Effect version even when the main workspace upgrades Effect.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";

import { readAvailabilityBaselineSchemas } from "./availability-query-baseline";

const Request = Schema.Struct({ token: Schema.String });
const CapabilityRequest = Schema.Struct({
  kind: Schema.Literals(["reservation-access", "invitation", "unlimited-pass"]),
  token: Schema.String,
  locale: Schema.Literals([
    "en-US",
    "cs-CZ",
    "de-DE",
    "uk-UA",
    "sk-SK",
    "vi-VN",
    "hi-IN",
  ]),
  orderId: Schema.String,
});
const CapabilitySuccess = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  httpOnly: Schema.Literal(true),
  maxAge: Schema.Int,
  path: Schema.Literal("/"),
  sameSite: Schema.Literal("lax"),
  secure: Schema.Literal(true),
  expiresAt: Schema.optionalKey(Schema.Int),
});
const CapabilityRejected = Schema.TaggedStruct(
  "CapabilityExchangeRejected",
  {}
);
const OpenSuccess = Schema.Struct({ accessToken: Schema.NonEmptyString });
const OneClickSuccess = Schema.Literals(["withdrawn", "unchanged"]);
const Rejected = Schema.TaggedStruct("CampaignUnsubscribeRejected", {});
const HttpExchangeHeaders = Schema.Array(
  Schema.Tuple([Schema.String, Schema.String])
);

const HttpExchangeRequest = Schema.Struct({
  surface: Schema.Literals([
    "better-auth",
    "customer-api",
    "admin-api",
    "agent-tools",
  ]),
  method: Schema.Literals([
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
  ]),
  pathAndQuery: Schema.String,
  headers: HttpExchangeHeaders,
  body: Schema.optional(Schema.Uint8Array),
});

const HttpExchangeResponse = Schema.Struct({
  status: Schema.Int,
  headers: HttpExchangeHeaders,
  body: Schema.Uint8Array,
});

const GatewayRejected = Schema.TaggedStruct("GatewaySurfaceRejected", {});
const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

const Table = Schema.Struct({
  id: Schema.NonEmptyString,
  _branchId: Schema.optionalKey(Schema.NonEmptyString),
  _cloudId: Schema.NonEmptyString,
  _sellerId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  _tableGroupId: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.String,
  seats: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
  locationName: Schema.optionalKey(Schema.String),
  positionX: Schema.optionalKey(Schema.String),
  positionY: Schema.optionalKey(Schema.String),
  rotation: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(
    Schema.Literals([
      "SQUARE",
      "SQUARE6",
      "CIRCLE2",
      "CIRCLE4",
      "DELIVERY",
      "CHAIR_SINGLE",
      "ROUND",
      "DOOR",
      "GENERIC",
      "CAR1",
      "CAR2",
    ])
  ),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  versionDate: Schema.optionalKey(Schema.String),
});

const ActiveReservationsRequest = Schema.Struct({
  startsAt: Schema.String,
  endsAt: Schema.String,
});

const ActiveReservation = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.Literals(["NEW", "CONFIRMED", "CANCELLED"]),
  _tableId: Schema.optionalKey(Schema.NonEmptyString),
  startDate: Schema.String,
  endDate: Schema.String,
  seats: Schema.String,
  unlimitedPassDay: Schema.optionalKey(Schema.Literal(true)),
  openSpaceMoveReplacement: Schema.optionalKey(Schema.Literal(true)),
});

const LimitationsRequest = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
});
const limitationFields = {
  date: Schema.String,
  sourceEventId: Schema.String,
  summary: Schema.optionalKey(Schema.String),
};
const LimitationsSuccess = Schema.Array(
  Schema.Union([
    Schema.TaggedStruct("FullyOccupied", limitationFields),
    Schema.TaggedStruct("PartiallyOccupied", {
      ...limitationFields,
      startsAt: Schema.String,
      endsAt: Schema.String,
    }),
  ])
);
const AvailabilityUnavailable = Schema.TaggedStruct(
  "ReservationAvailabilityUnavailable",
  {}
);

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

const CalendarDiscountRequest = Schema.Struct({ bookingDate: date });
const CalendarDiscountUnavailable = Schema.TaggedStruct(
  "ReservationPricingUnavailable",
  {}
);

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

const ReservationAdvertisement = Schema.Struct({
  product: Product,
  discountableSubtotal: Money,
  lastServiceDate: date,
  calendarSource: Schema.NullOr(CalendarDiscountSource),
  bookedAt: Schema.String,
});

const ReservationPromotionPreview = Schema.Struct({
  baseQuote: DiscountQuote,
  firstServiceDate: date,
  submittedCode: Schema.String,
});

const Advertisement = Schema.Struct({
  quote: DiscountQuote,
  complete: Schema.Boolean,
});
const PromotionPreview = Schema.NullOr(
  Schema.Struct({
    quote: DiscountQuote,
    application: AppliedDiscount,
  })
);

const FaqOccupancy = Schema.Struct({
  averageReservationsPerDay: Schema.Number,
  coworkSeatCapacity: Schema.Number,
});

const baselineSchemas = (tag: string) => {
  switch (tag) {
    case "Capabilities.exchange":
      return {
        requestSchema: CapabilityRequest,
        successSchema: CapabilitySuccess,
        rejectedSchema: CapabilityRejected,
      };
    case "EdgeGateway.forward":
      return {
        requestSchema: HttpExchangeRequest,
        successSchema: HttpExchangeResponse,
        rejectedSchema: GatewayRejected,
      };
    case "ReservationAvailability.tables":
      return {
        requestSchema: Schema.Void,
        successSchema: Schema.Array(Table),
        rejectedSchema: AvailabilityUnavailable,
      };
    case "ReservationAvailability.officeSeatCapacity":
      return {
        requestSchema: Schema.Void,
        successSchema: Schema.Number,
        rejectedSchema: AvailabilityUnavailable,
      };
    case "ReservationAvailability.faqOccupancy":
      return {
        requestSchema: Schema.Void,
        successSchema: FaqOccupancy,
        rejectedSchema: AvailabilityUnavailable,
      };
    case "ReservationAvailability.activeReservations":
      return {
        requestSchema: ActiveReservationsRequest,
        successSchema: Schema.Array(ActiveReservation),
        rejectedSchema: AvailabilityUnavailable,
      };
    case "ReservationAvailability.calendarLimitations":
      return {
        requestSchema: LimitationsRequest,
        successSchema: LimitationsSuccess,
        rejectedSchema: AvailabilityUnavailable,
      };
    case "ReservationPricing.advertisement":
      return {
        requestSchema: ReservationAdvertisement,
        successSchema: Advertisement,
        rejectedSchema: CalendarDiscountUnavailable,
      };
    case "ReservationPricing.previewCode":
      return {
        requestSchema: ReservationPromotionPreview,
        successSchema: PromotionPreview,
        rejectedSchema: CalendarDiscountUnavailable,
      };
    case "ReservationPricing.calendarSales":
      return {
        requestSchema: CalendarDiscountRequest,
        successSchema: Schema.Struct({
          sales: Schema.Array(CalendarSale),
          complete: Schema.Boolean,
        }),
        rejectedSchema: CalendarDiscountUnavailable,
      };
    case "ReservationPricing.calendarDefinitions":
      return {
        requestSchema: Schema.Struct({
          ids: Schema.Array(Schema.NonEmptyString),
        }),
        successSchema: Schema.Struct({
          definitions: Schema.Array(DiscountDefinition),
          complete: Schema.Boolean,
        }),
        rejectedSchema: CalendarDiscountUnavailable,
      };
    case "ReservationPricing.calendarDiscounts":
      return {
        requestSchema: CalendarDiscountRequest,
        successSchema: CalendarDiscountSource,
        rejectedSchema: CalendarDiscountUnavailable,
      };
    case "EmailPreferences.openPreferences":
      return {
        requestSchema: Request,
        successSchema: OpenSuccess,
        rejectedSchema: Rejected,
      };
    default:
      return {
        requestSchema: Request,
        successSchema: OneClickSuccess,
        rejectedSchema: Rejected,
      };
  }
};

export const readBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;

    return (
      tag: string,
      kind:
        | "request-payload"
        | "success"
        | "rejected"
        | "invalid-caller"
        | "request-frame"
        | "exit-frame",
      bytes: Uint8Array
    ): unknown => {
      const decode = <
        S extends Schema.Top & { readonly DecodingServices: never },
      >(
        schema: S
      ) => Schema.decodeUnknownSync(codecFor(schema));

      const { requestSchema, successSchema, rejectedSchema } =
        readAvailabilityBaselineSchemas(tag) ?? baselineSchemas(tag);
      const failure = Schema.Union([rejectedSchema, InvalidCaller]);
      switch (kind) {
        case "request-payload":
          return decode(requestSchema)(bytes);
        case "success":
          return decode(successSchema)(bytes);
        case "rejected":
          return decode(rejectedSchema)(bytes);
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
              payload: decode(requestSchema)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const exit = decode(
            Schema.Exit(successSchema, failure, Schema.Defect())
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

const CacheTag = Schema.String;
const CacheMutation = Schema.Struct({
  result: Schema.Boolean,
  invalidated: Schema.Array(CacheTag),
});

export const readCacheBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor } = yield* RpcSerialization.RpcSerialization;
    return (kind: "WorkspaceCacheTag" | "Mutation", bytes: Uint8Array) =>
      kind === "WorkspaceCacheTag"
        ? Schema.decodeSync(codecFor(CacheTag))(bytes)
        : Schema.decodeSync(codecFor(CacheMutation))(bytes);
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
