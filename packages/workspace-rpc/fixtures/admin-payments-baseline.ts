// Payment administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });

const Settlement = Schema.Struct({
  id: Schema.String,
  orderId: Schema.NullOr(Schema.String),
  paymentAttemptId: Schema.NullOr(Schema.String),
  accountKey: Schema.String,
  movementId: Schema.String,
  variableSymbol: Schema.NullOr(Schema.String),
  amountValue: Schema.NullOr(Schema.Number),
  currency: Schema.String,
  decimalAmount: Schema.NullOr(Schema.String),
  bookingDate: Schema.String,
  observedAt: Schema.String,
  disposition: Schema.Literals([
    "discrepancy",
    "winner",
    "recovery_pending",
    "review_required",
    "refund_required",
    "refunded",
  ]),
  discrepancyReason: Schema.NullOr(
    Schema.Literals([
      "reference_absent",
      "reference_invalid",
      "reference_unmatched",
      "non_credit",
      "amount_mismatch",
      "currency_mismatch",
    ])
  ),
  refundedAt: Schema.NullOr(Schema.String),
  refundTargetValue: Schema.NullOr(Schema.Number),
});
const paymentsUnavailable = tagged("AdminPaymentsUnavailable");

const NexiOperation = Schema.Struct({
  orderId: Schema.optional(Schema.String),
  operationId: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
  operationType: Schema.optional(Schema.String),
  operationResult: Schema.optional(Schema.String),
  operationTime: Schema.optional(Schema.String),
  amount: Schema.optional(Schema.String),
  currency: Schema.optional(Schema.String),
  cancelledOperationId: Schema.optional(Schema.String),
});
const Money = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
const Order = Schema.Struct({
  orderId: Schema.String,
  provider: Schema.NullOr(
    Schema.Struct({
      orderId: Schema.String,
      amount: Schema.optional(Schema.String),
      currency: Schema.optional(Schema.String),
      authorizedAmount: Schema.optional(Schema.String),
      capturedAmount: Schema.optional(Schema.String),
      lastOperationTime: Schema.optional(Schema.String),
      lastOperationType: Schema.optional(Schema.String),
      operations: Schema.Array(NexiOperation),
    })
  ),
  providerAvailable: Schema.Boolean,
  providerStatus: Schema.Literals([
    "available",
    "not_found",
    "not_returned",
    "unavailable",
  ]),
  link: Schema.NullOr(
    Schema.Struct({
      paymentAttemptId: Schema.String,
      reservationId: Schema.String,
      state: Schema.Literals([
        "created",
        "pending",
        "paid",
        "failed",
        "cancelled",
        "expired",
      ]),
      refundState: Schema.Literals(["not_required", "required", "refunded"]),
      stateLabel: Schema.String,
      failureCode: Schema.NullOr(Schema.String),
      amount: Money,
      refundTarget: Schema.NullOr(Money),
      refundedAmount: Schema.NullOr(Money),
      refundedAt: Schema.NullOr(Schema.String),
      attemptCreatedAt: Schema.String,
      providerOrderCreatedAt: Schema.NullOr(Schema.String),
      providerOrderCreatedAtEstimated: Schema.Boolean,
      updatedAt: Schema.String,
    })
  ),
});
const Operation = Schema.Struct({
  ...NexiOperation.fields,
  linkedReservationId: Schema.NullOr(Schema.String),
});
const listRange = {
  fromTime: Schema.optionalKey(Schema.String),
  toTime: Schema.optionalKey(Schema.String),
  maxRecords: Schema.optionalKey(Schema.Number),
};
const page = <S extends Schema.Top>(item: S) =>
  Schema.Struct({
    items: Schema.Array(item),
    providerAvailable: Schema.Boolean,
    truncated: Schema.Boolean,
  });

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminPayments.listOrders":
      return {
        request: Schema.Struct(listRange),
        success: page(Order),
        error: paymentsUnavailable,
      };
    case "AdminPayments.loadOrder":
      return {
        request: Schema.Struct({ orderId: Schema.String }),
        success: Order,
        error: paymentsUnavailable,
      };
    case "AdminPayments.listOperations":
      return {
        request: Schema.Struct({
          ...listRange,
          channel: Schema.optionalKey(Schema.String),
          operationType: Schema.optionalKey(Schema.String),
        }),
        success: page(Operation),
        error: paymentsUnavailable,
      };
    case "AdminPayments.loadOperation":
      return {
        request: Schema.Struct({ operationId: Schema.String }),
        success: Schema.Struct({
          operationId: Schema.String,
          operation: Schema.NullOr(NexiOperation),
          providerAvailable: Schema.Boolean,
          providerStatus: Schema.Literals([
            "available",
            "not_found",
            "unavailable",
          ]),
          linkedReservationId: Schema.NullOr(Schema.String),
        }),
        error: paymentsUnavailable,
      };
    case "AdminPayments.listFioOrderMovements":
      return {
        request: Schema.Struct({ orderId: Schema.String }),
        success: Schema.Array(Settlement),
        error: paymentsUnavailable,
      };
    case "AdminPayments.listFioSettlementQueue":
      return {
        request: Schema.Struct({
          kind: Schema.Literals(["unmatched", "refund_required"]),
          beforeId: Schema.optionalKey(Schema.String),
        }),
        success: Schema.Array(Settlement),
        error: paymentsUnavailable,
      };
    case "AdminPayments.recordFioManualRefund":
      return {
        request: Schema.Struct({ settlementId: Schema.String }),
        success: mutation(
          Schema.Struct({ orderId: Schema.String, refundedAt: Schema.String })
        ),
        error: Schema.Union([
          tagged("FioRefundUnavailable"),
          paymentsUnavailable,
        ]),
      };
    default:
      throw new Error(`Unknown payment administration RPC: ${tag}`);
  }
};

export const readAdminPaymentsBaseline = Effect.runSync(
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
