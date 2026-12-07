import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const openSchemas = {
  request: Schema.Struct({
    payState: Schema.String.check(
      Schema.isPattern(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){3}$/)
    ).pipe(Schema.brand("PayStateToken")),
    reservationKind: Schema.optionalKey(
      Schema.Literals(["cowork", "meeting-room", "office", "table"])
    ),
  }),
  success: Schema.JsonObject,
  error: Schema.TaggedStruct("PayStateRejected", {}),
};

// This records the shape consumed by a basic cowork Pay page. Decode the
// outer wire value as JSON, then check the frozen checkout fields.
const Amount = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.Literal("CZK"),
});

const BasicCoworkPayState = Schema.Struct({
  kid: Schema.NonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
  locale: Schema.Literal("cs-CZ"),
  orderId: Schema.String.check(Schema.isUUID()),
  bookedAt: Schema.NonEmptyString,
  holdExpiresAt: Schema.NonEmptyString,
  checkoutSessionId: Schema.NonEmptyString,
  acceptedTotal: Amount,
  changedKeys: Schema.Struct({
    sectionKeys: Schema.Array(Schema.String),
    itemKeys: Schema.Array(Schema.String),
  }),
  reservation: Schema.Struct({
    kind: Schema.Literal("cowork"),
    name: Schema.NonEmptyString,
    email: Schema.NonEmptyString,
    phone: Schema.NonEmptyString,
    billing: Schema.Struct({
      purpose: Schema.Literal("personal"),
      invoice: Schema.Literal("none"),
    }),
    entryTier: Schema.Literal("basic"),
    coffee: Schema.Boolean,
    date: Schema.NonEmptyString,
  }),
  quote: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        type: Schema.Literal("cowork"),
        tier: Schema.Literal("basic"),
        amount: Amount,
      })
    ),
    fingerprint: Schema.NonEmptyString,
    payment: Schema.Struct({
      expectedPrice: Amount,
      undiscountedPrice: Amount,
      discounts: Schema.Array(Schema.Never),
    }),
  }),
});

const decodeBasicCoworkPayState = Schema.decodeUnknownSync(
  BasicCoworkPayState,
  { onExcessProperty: "error" }
);

export const readCheckoutBaseline = Effect.runSync(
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
      const schemas =
        tag === "Checkout.reissuePayState"
          ? {
              ...openSchemas,
              success: Schema.Struct({
                result: Schema.Struct({ payUrl: Schema.NonEmptyString }),
                invalidated: Schema.Array(Schema.Never),
              }),
            }
          : openSchemas;

      const validateSuccess = (value: typeof schemas.success.Type) =>
        tag === "Checkout.openPayState"
          ? decodeBasicCoworkPayState(value)
          : value;

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return validateSuccess(decode(schemas.success)(bytes));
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
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: validateSuccess(exit.value) }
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
