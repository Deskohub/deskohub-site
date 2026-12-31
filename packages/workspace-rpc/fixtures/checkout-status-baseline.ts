import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";
import { publications } from "./checkout-replay-baseline";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

const returnOutcome = Schema.Literals(["success", "cancelled", "unknown"]);

const money = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.String,
});

const paymentAnalyticsAttempt = Schema.Struct({
  id: Schema.NonEmptyString,
  workspaceReservationId: Schema.NullOr(Schema.NonEmptyString),
  provider: Schema.Literals(["nexi", "mock", "internal", "fio"]),
  amount: money,
});

const analytics = Schema.Array(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["started", "completed"]),
      attempt: paymentAnalyticsAttempt,
      timestamp: Schema.NonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal("failed"),
      attempt: paymentAnalyticsAttempt,
      timestamp: Schema.NonEmptyString,
      failureReason: Schema.TemplateLiteral([
        Schema.Literals(["nexi", "mock"]),
        "_",
        Schema.String,
      ]),
    }),
  ])
);
const page = Schema.Struct({
  result: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("pass-purchase") }),
    Schema.Struct({
      kind: Schema.Literal("reservation"),
      status: Schema.JsonObject,
      analytics,
      signInRequired: Schema.Boolean,
      forgetReferral: Schema.optionalKey(Schema.Literal(true)),
      reviewSandbox: Schema.optionalKey(Schema.Literal(true)),
      recordedRefund: Schema.optionalKey(money),
    }),
  ]),
  invalidated: Schema.Array(Schema.String),
});

const schemas = {
  request: Schema.Struct({
    orderId: Schema.String,
    returnOutcome,
    includeSupportContact: Schema.optionalKey(Schema.Boolean),
    provider: Schema.Literals(["nexi", "mock", "fallback"]),
    release: Schema.optionalKey(Schema.Struct({ seatingMap: Schema.Boolean })),
    referralCode: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    result: Schema.Struct({
      authorized: Schema.Boolean,
      status: Schema.JsonObject,
      analytics,
      publications,
    }),
    invalidated: Schema.Array(Schema.String),
  }),
  error: Schema.TaggedStruct("CheckoutStatusUnavailable", {}),
};

export const readCheckoutStatusBaseline = Effect.runSync(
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
      const success = tag === "Checkout.statusPage" ? page : schemas.success;
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(success)(bytes);
        case "rejected":
          return decode(schemas.error)(bytes);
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
          const exit = decode(Schema.Exit(success, failure, Schema.Defect()))(
            message.exit
          );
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
