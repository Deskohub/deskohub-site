import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const release = Schema.Struct({ released: Schema.optionalKey(Schema.Boolean) });
const error = Schema.Union([
  Schema.TaggedStruct("AccountAccessRefused", {
    reason: Schema.Literals([
      "not-configured",
      "unauthenticated",
      "unverified-email",
      "link-required",
      "unavailable",
    ]),
    linkReason: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("AvatarUnavailable", {
    reason: Schema.Literals(["withheld", "namespace"]),
  }),
]);
const retryable = Schema.Struct({ status: Schema.Literal("retryable") });

const schemasFor = (tag: string) => {
  switch (tag) {
    case "Avatar.prepareUpload":
      return {
        request: release,
        success: Schema.Struct({
          token: Schema.String,
          url: Schema.String,
          fields: Schema.Record(Schema.String, Schema.String),
        }),
      };
    case "Avatar.commitUpload":
      return {
        request: Schema.Struct({
          released: Schema.optionalKey(Schema.Boolean),
          token: Schema.String,
        }),
        success: mutation(
          Schema.Union([
            Schema.Struct({
              status: Schema.Literal("uploaded"),
              avatar: Schema.Struct({
                url: Schema.String,
                version: Schema.optional(Schema.Finite),
              }),
            }),
            Schema.Struct({
              status: Schema.Literal("rejected"),
              reason: Schema.String,
            }),
            retryable,
          ])
        ),
      };
    default:
      return {
        request: release,
        success: mutation(
          Schema.Union([
            Schema.Struct({ status: Schema.Literal("removed") }),
            retryable,
          ])
        ),
      };
  }
};

/** Reads recorded avatar bytes with the published wire shapes. */
export const readAvatarBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const errorView = (decoded: { readonly _tag: string }) =>
      "reason" in decoded
        ? { _tag: decoded._tag, reason: decoded.reason }
        : { _tag: decoded._tag };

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
          return errorView(decode(error)(bytes));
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
          const exit = decode(
            Schema.Exit(
              schemas.success,
              Schema.Union([error, InvalidCaller]),
              Schema.Defect()
            )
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
