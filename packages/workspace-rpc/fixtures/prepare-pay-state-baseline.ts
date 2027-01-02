import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const schemas = {
  request: Schema.Struct({
    submission: Schema.JsonObject,
    release: Schema.optionalKey(
      Schema.Struct({
        calendarSales: Schema.Boolean,
        customerDiscounts: Schema.Boolean,
        discountCodes: Schema.Boolean,
        referrals: Schema.Boolean,
        coworkPasses: Schema.Boolean,
        office: Schema.Boolean,
        teamTable: Schema.Boolean,
        overnight: Schema.Boolean,
      })
    ),
    referralCode: Schema.optionalKey(Schema.String),
    analyticsConsent: Schema.optionalKey(
      Schema.Struct({
        decision: Schema.Literals(["grant", "withdraw"]),
        locale: Schema.Literals([
          "cs-CZ",
          "de-DE",
          "en-US",
          "hi-IN",
          "sk-SK",
          "uk-UA",
          "vi-VN",
        ]),
        decidedAt: Schema.optionalKey(Schema.String),
        documentHash: Schema.String,
      })
    ),
    marketingDocumentHash: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    result: Schema.JsonObject,
    invalidated: Schema.Array(Schema.String),
  }),
  error: Schema.TaggedStruct("PayStateRejected", {}),
};

export const readPreparePayStateBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      _tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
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
