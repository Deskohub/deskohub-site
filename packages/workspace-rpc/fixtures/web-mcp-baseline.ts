// WebMCP contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const Money = Schema.Struct({ amount: Schema.Finite, currency: Schema.String });
const schemas = {
  request: Schema.Struct({
    input: Schema.Json,
    release: Schema.Struct({
      coworkPasses: Schema.Boolean,
      office: Schema.Boolean,
      teamTable: Schema.Boolean,
      overnight: Schema.Boolean,
    }),
  }),
  success: Schema.Union([
    Schema.TaggedStruct("Quoted", {
      quote: Schema.Struct({
        family: Schema.String,
        total: Money,
        regular_price: Money,
        discount: Money,
        lines: Schema.optionalKey(
          Schema.Tuple([
            Schema.Struct({
              type: Schema.Literal("table-base"),
              seats: Schema.Int,
              amount: Money,
            }),
            Schema.Struct({
              type: Schema.Literal("table-usage"),
              duration_minutes: Schema.Int,
              amount: Money,
            }),
          ])
        ),
        quoted_at: Schema.String,
        note: Schema.String,
        reservation_url: Schema.String,
        advertised_price_token: Schema.String,
      }),
    }),
    Schema.TaggedStruct("Refused", {
      error: Schema.Struct({
        code: Schema.String,
        message: Schema.String,
        field: Schema.optionalKey(Schema.String),
        earliest: Schema.optionalKey(Schema.String),
        latest: Schema.optionalKey(Schema.String),
      }),
    }),
  ]),
  error: Schema.Union([
    Schema.TaggedStruct("WebMcpPassesClosed", {}),
    Schema.TaggedStruct("WebMcpCustomerUnauthorized", {}),
    Schema.TaggedStruct("WebMcpUnavailable", {}),
  ]),
};

export const readWebMcpBaseline = Effect.runSync(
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
      if (tag !== "WebMcp.prepareQuote")
        throw new Error(`Unknown WebMCP RPC: ${tag}`);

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
