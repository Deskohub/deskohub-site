// EdgeGateway.forwardStream contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";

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
const HttpExchangeChunk = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Head"),
    status: Schema.Int,
    headers: HttpExchangeHeaders,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Body"),
    bytes: Schema.Uint8Array,
  }),
]);
const GatewayRejected = Schema.TaggedStruct("GatewaySurfaceRejected", {});
const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

export type EdgeGatewayStreamSampleKind =
  | "request-payload"
  | "request-frame"
  | "chunk"
  | "chunk-frame"
  | "rejected"
  | "exit-frame";

export const readEdgeGatewayStreamBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const decodeFrame = (bytes: Uint8Array) => {
      const parser = makeUnsafe();
      const midpoint = Math.floor(bytes.length / 2);
      const frames = [
        ...parser.decode(bytes.subarray(0, midpoint)),
        ...parser.decode(bytes.subarray(midpoint)),
      ];
      if (frames.length !== 1) throw new Error("Expected one baseline frame");
      return Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(frames[0]);
    };

    return (kind: EdgeGatewayStreamSampleKind, bytes: Uint8Array): unknown => {
      switch (kind) {
        case "request-payload":
          return decode(HttpExchangeRequest)(bytes);
        case "chunk":
          return decode(HttpExchangeChunk)(bytes);
        case "rejected":
          return decode(GatewayRejected)(bytes);
        case "request-frame":
        case "chunk-frame":
        case "exit-frame": {
          const message = decodeFrame(bytes);
          switch (message._tag) {
            case "Request":
              return {
                ...message,
                payload: decode(HttpExchangeRequest)(message.payload),
              };
            case "Chunk":
              return {
                _tag: message._tag,
                requestId: message.requestId,
                values: decode(Schema.NonEmptyArray(HttpExchangeChunk))(
                  message.values
                ),
              };
            case "Exit": {
              const exit = decode(
                Schema.Exit(
                  Schema.Void,
                  Schema.Union([GatewayRejected, InvalidCaller]),
                  Schema.Defect()
                )
              )(message.exit);
              return {
                _tag: message._tag,
                requestId: message.requestId,
                exit: Exit.isSuccess(exit)
                  ? { _tag: "Success" }
                  : {
                      _tag: "Failure",
                      error: Option.getOrThrow(
                        Cause.findErrorOption(exit.cause)
                      )._tag,
                    },
              };
            }
            default:
              throw new Error(`Unexpected baseline frame: ${message._tag}`);
          }
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
