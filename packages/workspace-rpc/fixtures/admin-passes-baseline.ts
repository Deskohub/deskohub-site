// Pass administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const passesUnavailable = Schema.TaggedStruct("AdminPassesUnavailable", {});

const Money = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
const Product = Schema.Literals(["entry-pack", "unlimited"]);
const Tier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const storedStatuses = [
  "pending_payment",
  "active",
  "depleted",
  "expired",
  "cancelled",
  "withdrawn",
  "void",
] as const;
const Status = Schema.Literals([...storedStatuses, "scheduled"]);
const Party = Schema.Struct({
  customerId: Schema.NullOr(Schema.String),
  name: Schema.NullOr(
    Schema.Struct({
      displayName: Schema.String,
      hasName: Schema.Boolean,
      lifecycle: Schema.Literals(["active", "deleted", "expired"]),
    })
  ),
  email: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
});
const Summary = Schema.Struct({
  id: Schema.String,
  product: Product,
  tier: Tier,
  entryCount: Schema.NullOr(Schema.Literals([5, 10])),
  entriesLeft: Schema.NullOr(Schema.Number),
  status: Status,
  validFrom: Schema.String,
  validUntil: Schema.String,
  accessEndsOn: Schema.NullOr(Schema.String),
  day: Schema.NullOr(Schema.Number),
  complimentary: Schema.Boolean,
  claimed: Schema.NullOr(Schema.Boolean),
  holder: Party,
  buyer: Schema.NullOr(Party),
  paid: Schema.NullOr(Money),
});
const PassWithdrawal = Schema.Struct({
  passId: Schema.String,
  product: Product,
  submittedAt: Schema.String,
  refundAmount: Money,
  settlement: Schema.Literals(["settled", "in_progress", "needs_attention"]),
  steps: Schema.Array(
    Schema.Struct({
      step: Schema.Literals([
        "receipt",
        "operator_notice",
        "contract_cancellation",
      ]),
      status: Schema.Literals(["done", "failed", "pending"]),
      doneAt: Schema.NullOr(Schema.String),
      attempts: Schema.Number,
      failureCode: Schema.NullOr(Schema.String),
      retryAt: Schema.NullOr(Schema.String),
    })
  ),
  isHeldUp: Schema.Boolean,
  blocker: Schema.NullOr(
    Schema.Literals(["pass-change", "dotypos-unavailable"])
  ),
  days: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      reason: Schema.Literals([
        "not-cancelled",
        "moved-to-kept-day",
        "two-bookings",
        "booking-not-found",
        "desk-move",
      ]),
      bookedOn: Schema.Array(Schema.String),
    })
  ),
  givenAwayDays: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      bookedOn: Schema.Array(Schema.String),
    })
  ),
});
const early = Schema.optionalKey(Schema.Literal(true));
const Detail = Schema.Struct({
  pass: Summary,
  storedStatus: Schema.Literals(storedStatuses),
  today: Schema.String,
  accessEndsOn: Schema.NullOr(Schema.String),
  paymentState: Schema.Literals([
    "not_started",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
    "complimentary",
  ]),
  fulfillmentState: Schema.Literals([
    "not_started",
    "processing",
    "awaiting_delivery",
    "fulfilled",
    "failed",
  ]),
  activePaymentAttemptId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  paidAt: Schema.NullOr(Schema.String),
  coffee: Schema.Boolean,
  monitor: Schema.NullOr(
    Schema.Literals(["2x27-qhd", "2x32-qhd", "2x27-4k", "2x32-4k"])
  ),
  attempts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.Literals([
        "created",
        "pending",
        "paid",
        "failed",
        "cancelled",
        "expired",
      ]),
      provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
      providerOrderId: Schema.NullOr(Schema.String),
      refundState: Schema.Literals(["not_required", "required", "refunded"]),
      refundTargetValue: Schema.NullOr(Schema.Number),
      refundedAmountValue: Schema.NullOr(Schema.Number),
      refundedAt: Schema.NullOr(Schema.String),
      value: Schema.Number,
      exponent: Schema.Number,
      currency: Schema.String,
      createdAt: Schema.String,
    })
  ),
  consent: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      documentKey: Schema.String,
      documentPath: Schema.String,
      accepted: Schema.Boolean,
      acceptedAt: Schema.String,
      acknowledgements: Schema.NullOr(
        Schema.Struct({
          earlyPerformanceConsent: early,
          entryPackEarlyStartRequested: early,
          unlimitedPassEarlyStartRequested: early,
        })
      ),
    })
  ),
  withdrawal: Schema.NullOr(
    Schema.Struct({
      submittedAt: Schema.String,
      cancelledAt: Schema.NullOr(Schema.String),
      value: Schema.Number,
      currency: Schema.String,
      exponent: Schema.Number,
    })
  ),
  claims: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      reservationId: Schema.String,
      status: Schema.Literals(["reserved", "consumed", "released"]),
    })
  ),
  days: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      date: Schema.NullOr(Schema.String),
      tableId: Schema.NullOr(Schema.String),
      accessIssued: Schema.Boolean,
      status: Schema.Literals([
        "draft",
        "creating_hold",
        "held",
        "hold_expired",
        "confirming",
        "confirmed",
        "cancelling",
        "cancelled",
        "cancellation_failed",
      ]),
    })
  ),
  moves: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      date: Schema.NullOr(Schema.String),
      sourceTableId: Schema.String,
      targetTableId: Schema.String,
      requestedAt: Schema.String,
      attachedAt: Schema.NullOr(Schema.String),
      ambiguousAt: Schema.NullOr(Schema.String),
      settledAt: Schema.NullOr(Schema.String),
    })
  ),
  deskLabels: Schema.Array(
    Schema.Struct({ tableId: Schema.String, label: Schema.String })
  ),
  withdrawalProgress: Schema.optionalKey(PassWithdrawal),
});

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminPasses.getAvailability":
      return {
        request: Schema.Undefined,
        success: Schema.Boolean,
        error: passesUnavailable,
      };
    case "AdminPasses.listPasses":
      return {
        request: Schema.Struct({
          product: Schema.optionalKey(Product),
          tier: Schema.optionalKey(Tier),
          status: Schema.optionalKey(Status),
          source: Schema.optionalKey(
            Schema.Literals(["paid", "gift", "complimentary"])
          ),
          query: Schema.optionalKey(Schema.String),
          page: Schema.optionalKey(Schema.Number),
        }),
        success: Schema.Struct({
          passes: Schema.Array(Summary),
          total: Schema.Number,
          hasNextPage: Schema.Boolean,
          searchIncomplete: Schema.Boolean,
        }),
        error: passesUnavailable,
      };
    case "AdminPasses.getPass":
      return {
        request: Schema.Struct({ passId: Schema.String }),
        success: Schema.Union([
          Schema.Struct({ kind: Schema.Literal("found"), pass: Detail }),
          Schema.Struct({ kind: Schema.Literal("absent") }),
        ]),
        error: passesUnavailable,
      };
    case "AdminPasses.listCustomerPasses":
      return {
        request: Schema.Struct({ customerId: Schema.String }),
        success: Schema.Struct({
          held: Schema.Array(Summary),
          boughtForOthers: Schema.Array(Summary),
          spent: Schema.Array(Money),
        }),
        error: passesUnavailable,
      };
    case "AdminPasses.listReservationPassLinks":
      return {
        request: Schema.Struct({ reservationIds: Schema.Array(Schema.String) }),
        success: Schema.Array(
          Schema.Struct({
            reservationId: Schema.String,
            product: Product,
            passId: Schema.String,
          })
        ),
        error: passesUnavailable,
      };
    case "AdminPasses.changePass":
      return {
        request: Schema.Struct({
          locale: Schema.String,
          requestId: Schema.String,
          reason: Schema.String,
          change: Schema.Union([
            Schema.TaggedStruct("grant", {
              email: Schema.String,
              recipientName: Schema.optionalKey(Schema.String),
              selection: Schema.Union([
                Schema.Struct({
                  kind: Schema.Literal("entry-pack"),
                  tier: Tier,
                  size: Schema.Literals([5, 10]),
                }),
                Schema.Struct({
                  startDate: Schema.String,
                  tier: Schema.Literal("open-space"),
                  coffee: Schema.Boolean,
                }),
                Schema.Struct({
                  startDate: Schema.String,
                  tier: Schema.Literal("reserved-desk"),
                }),
                Schema.Struct({
                  startDate: Schema.String,
                  tier: Schema.Literal("reserved-desk-workstation"),
                  monitorOption: Schema.String,
                }),
              ]),
            }),
            Schema.TaggedStruct("reassign", {
              email: Schema.String,
              recipientName: Schema.optionalKey(Schema.String),
              passId: Schema.String,
              expectedHolderAccountId: Schema.String,
              expectedHolderVersion: Schema.Number,
            }),
            Schema.TaggedStruct("validity", {
              passId: Schema.String,
              expectedValidUntil: Schema.String,
              lastDay: Schema.String,
              refundValue: Schema.Number,
            }),
            Schema.TaggedStruct("cancel", {
              passId: Schema.String,
              expectedValidUntil: Schema.String,
              refundValue: Schema.Number,
              sendCancellationEmail: Schema.Boolean,
            }),
          ]),
        }),
        success: Schema.Struct({
          passId: Schema.String,
          status: Schema.Literals(["completed", "failed", "pending"]),
        }),
        error: Schema.Union([
          Schema.TaggedStruct("AdminPassChangeRefused", {
            reason: Schema.String,
          }),
          passesUnavailable,
        ]),
      };
    case "AdminPasses.listHeldChanges":
      return {
        request: Schema.Undefined,
        success: Schema.Struct({
          total: Schema.Number,
          changes: Schema.Array(
            Schema.Struct({
              passId: Schema.String,
              product: Product,
              change: Schema.Literals([
                "grant",
                "reassign",
                "validity",
                "cancel",
              ]),
              requestedAt: Schema.String,
              lastAttemptAt: Schema.NullOr(Schema.String),
              isBeingUndone: Schema.Boolean,
              days: Schema.Array(Schema.String),
              undecidedBookings: Schema.Array(
                Schema.Struct({
                  reservationId: Schema.String,
                  day: Schema.String,
                })
              ),
            })
          ),
        }),
        error: passesUnavailable,
      };
    case "AdminPasses.listUnreleased":
      return {
        request: Schema.Undefined,
        success: Schema.Struct({
          total: Schema.Number,
          passes: Schema.Array(
            Schema.Struct({
              passId: Schema.String,
              validFrom: Schema.String,
              days: PassWithdrawal.fields.days,
            })
          ),
        }),
        error: passesUnavailable,
      };
    case "AdminPasses.listHeldWithdrawals":
      return {
        request: Schema.Undefined,
        success: Schema.Struct({
          total: Schema.Number,
          withdrawals: Schema.Array(
            Schema.Struct({
              passId: Schema.String,
              product: Product,
              submittedAt: Schema.String,
            })
          ),
        }),
        error: passesUnavailable,
      };
    case "AdminPasses.retryWithdrawal":
      return {
        request: Schema.Struct({ passId: Schema.String }),
        success: Schema.Struct({
          result: Schema.Struct({
            outcome: Schema.Literals([
              "settled",
              "failed",
              "already_settled",
              "in_progress",
            ]),
            withdrawal: PassWithdrawal,
          }),
          invalidated: Schema.Array(Schema.String),
        }),
        error: Schema.Union([
          Schema.TaggedStruct("AdminPassWithdrawalNotFound", {}),
          passesUnavailable,
        ]),
      };
    default:
      throw new Error(`Unknown pass administration RPC: ${tag}`);
  }
};

export const readAdminPassesBaseline = Effect.runSync(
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
