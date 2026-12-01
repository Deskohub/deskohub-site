// Customer administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const customersUnavailable = tagged("AdminCustomersUnavailable");

const Money = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
const MarketingConsent = Schema.Literals(["absent", "active", "withdrawn"]);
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
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);
const Customer = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  hasName: Schema.Boolean,
  lifecycle: Schema.Literals(["active", "expired", "deleted"]),
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});
const Summary = Schema.Struct({
  customer: Schema.NullOr(Customer),
  customerId: Schema.String,
  marketingConsent: MarketingConsent,
  reservationCount: Schema.Number,
  lastActivityAt: Schema.String,
});
const criteria = {
  direction: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  marketingConsent: Schema.optionalKey(MarketingConsent),
  sort: Schema.optionalKey(Schema.Literals(["activity", "reservations"])),
};
const Attempt = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals([
    "created",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
  ]),
  refundState: Schema.Literals(["not_required", "required", "refunded"]),
  providerOrderId: Schema.NullOr(Schema.String),
  provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
  providerLabel: Schema.String,
  stateLabel: Schema.String,
  failureCode: Schema.NullOr(Schema.String),
  amount: Money,
  refundTarget: Schema.NullOr(Money),
  refundedAmount: Schema.NullOr(Money),
  refundedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
const Reservation = Schema.Struct({
  id: Schema.String,
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      refundAmount: Money,
      refundAmountDue: Money,
      settlement: Schema.Literals([
        "settled",
        "in_progress",
        "needs_attention",
      ]),
    })
  ),
  dotyposReservationId: Schema.NullOr(Schema.String),
  customerId: Schema.String,
  customer: Schema.NullOr(Customer),
  liveDetailsAvailable: Schema.Boolean,
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  setupStartsAt: Schema.NullOr(Schema.String),
  date: Schema.NullOr(Schema.String),
  type: Schema.Literals(["cowork", "meeting-room", "office", "table"]),
  product: Product,
  typeLabel: Schema.String,
  purpose: Schema.NullOr(Schema.Literals(["personal", "business"])),
  status: Schema.Struct({
    group: Schema.Literals([
      "attention",
      "in_progress",
      "complete",
      "cancelled",
    ]),
    code: Schema.Literals([
      "recovering_payment",
      "recovery_review",
      "refunded",
      "refund_required",
      "cancellation_issue",
      "abandoned",
      "cancelled",
      "confirmation_issue",
      "cancelling",
      "complete",
      "expired",
      "delivering_confirmation",
      "confirming",
      "payment_pending",
      "payment_failed",
      "payment_expired",
      "awaiting_payment",
      "starting",
      "in_progress",
      "withdrawn",
    ]),
    label: Schema.String,
  }),
  statusNote: Schema.NullOr(Schema.String),
  statusNoteCode: Schema.NullOr(
    Schema.Literals([
      "needs_refund",
      "recovery_in_progress",
      "recovery_review",
      "refunded",
      "refund_required",
      "payment_review",
      "cancelled_in_dotypos",
    ])
  ),
  createdAt: Schema.String,
  latestPayment: Schema.NullOr(Attempt),
  updatedAt: Schema.String,
});
const customerRequest = Schema.Struct({ customerId: Schema.String });

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminCustomers.listCustomers":
      return {
        request: Schema.Struct({
          ...criteria,
          page: Schema.optionalKey(Schema.Number),
        }),
        success: Schema.Struct({
          dateFilterUnavailable: Schema.Boolean,
          items: Schema.Array(Summary),
          page: Schema.Number,
          pageCount: Schema.Number,
          total: Schema.Number,
        }),
        error: customersUnavailable,
      };
    case "AdminCustomers.searchCustomers":
      return {
        request: Schema.Struct({ query: Schema.String }),
        success: Schema.Struct({
          kind: Schema.Literals(["matched", "not-found", "ambiguous"]),
          customers: Schema.Array(Customer),
        }),
        error: customersUnavailable,
      };
    case "AdminCustomers.getCustomer":
      return {
        request: customerRequest,
        success: Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("found"),
            customer: Schema.Struct({
              ...Customer.fields,
              discountGroupId: Schema.NullOr(Schema.String),
            }),
          }),
          Schema.Struct({ kind: Schema.Literal("absent") }),
        ]),
        error: customersUnavailable,
      };
    case "AdminCustomers.getCustomerActivity":
      return {
        request: customerRequest,
        success: Schema.Struct({
          reservations: Schema.Array(Reservation),
          reservationHistoryTruncated: Schema.Boolean,
          transactions: Schema.Array(
            Schema.Struct({
              attempt: Attempt,
              reservation: Schema.Struct({
                id: Schema.String,
                typeLabel: Schema.String,
                product: Product,
              }),
            })
          ),
          transactionHistoryTruncated: Schema.Boolean,
          stats: Schema.Struct({
            reservationCount: Schema.Number,
            favoriteProduct: Schema.NullOr(Schema.String),
            favoriteReservationProduct: Schema.NullOr(Product),
            revenue: Schema.Array(Money),
            discountSavings: Schema.Array(Money),
          }),
          marketingConsent: Schema.NullOr(
            Schema.Struct({
              documentHash: Schema.String,
              locale: Schema.String,
              grantedAt: Schema.String,
              withdrawnAt: Schema.NullOr(Schema.String),
            })
          ),
        }),
        error: customersUnavailable,
      };
    case "AdminCustomers.getCustomerReservationActivity":
      return {
        request: customerRequest,
        success: Schema.Struct({
          from: Schema.String,
          to: Schema.String,
          dates: Schema.NullOr(
            Schema.Array(
              Schema.Struct({
                date: Schema.String,
                count: Schema.Number,
                category: Schema.Literals([
                  "cowork-basic",
                  "cowork-plus",
                  "cowork-profi",
                  "cowork-open-space",
                  "cowork-reserved-desk",
                  "meeting-room",
                  "office",
                  "table",
                ]),
              })
            )
          ),
        }),
        error: customersUnavailable,
      };
    case "AdminCustomers.listCustomerReservations":
      return {
        request: Schema.Struct({
          customerId: Schema.String,
          page: Schema.optionalKey(Schema.Number),
        }),
        success: Schema.Struct({
          items: Schema.Array(Reservation),
          page: Schema.Number,
          pageCount: Schema.Number,
          total: Schema.Number,
        }),
        error: customersUnavailable,
      };
    case "AdminCustomers.exportCustomers":
      return {
        request: Schema.Struct(criteria),
        success: Schema.Array(Summary),
        error: Schema.Union([
          tagged("AdminCustomerExportUnavailable"),
          customersUnavailable,
        ]),
      };
    default:
      throw new Error(`Unknown customer administration RPC: ${tag}`);
  }
};

export const readAdminCustomersBaseline = Effect.runSync(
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
      const schemas = schemasFor(tag);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return { _tag: decode(schemas.error)(bytes)._tag };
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
          const failure = Schema.Union([schemas.error, InvalidCaller]);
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
