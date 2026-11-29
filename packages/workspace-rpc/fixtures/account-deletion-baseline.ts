// Account deletion's deployed contract, read on the baseline Effect version
// so the recorded bytes stay readable when the workspace upgrades Effect.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const refused = Schema.TaggedStruct("AccountAccessRefused", {
  reason: Schema.String,
  linkReason: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

const schemasFor = (tag: string) => {
  if (tag !== "Account.deleteAccount") {
    throw new Error(`Unknown account deletion baseline: ${tag}`);
  }
  return {
    request: Schema.Void,
    success: Schema.Struct({
      result: Schema.Struct({
        deletion: Schema.Struct({ status: Schema.String }),
        setCookies: Schema.Array(Schema.String),
        personAnonymisation: Schema.NullOr(
          Schema.Struct({
            reason: Schema.Literal("deleted-account"),
            accountId: Schema.String,
          })
        ),
      }),
      invalidated: Schema.Array(Schema.String),
    }),
  };
};

export const readAccountDeletionBaseline = Effect.runSync(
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
        case "rejected": {
          const { _tag, reason } = decode(refused)(bytes);
          return { _tag, reason };
        }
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
              Schema.Union([refused, InvalidCaller]),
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
