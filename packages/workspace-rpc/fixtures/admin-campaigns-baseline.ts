// Campaign administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminCampaigns.runOperation":
      return {
        request: Schema.Struct({
          operation: Schema.String,
          input: Schema.Json,
        }),
        success: Schema.Union([
          Schema.TaggedStruct("Success", { output: Schema.Json }),
          Schema.TaggedStruct("Failure", { error: Schema.Json }),
        ]),
        error: Schema.TaggedStruct("AdminCampaignsUnavailable", {}),
      };
    case "AdminCampaigns.listPublishedEmails":
      return {
        request: Schema.Void,
        success: Schema.Array(
          Schema.Struct({
            emailId: Schema.String,
            title: Schema.String,
            locales: Schema.Array(Schema.String),
            compatibleWithOnce: Schema.Boolean,
            compatibleWithAutomated: Schema.Boolean,
            requiredTriggers: Schema.Array(Schema.String),
          })
        ),
        error: Schema.TaggedStruct("AdminCampaignsUnavailable", {}),
      };
    case "AdminCampaigns.listDiscountGroups":
      return {
        request: Schema.Void,
        success: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.NullOr(Schema.String),
          })
        ),
        error: Schema.TaggedStruct("AdminCampaignsUnavailable", {}),
      };
    default:
      throw new Error(`Unknown campaign administration RPC: ${tag}`);
  }
};

/** Reads recorded campaign administration bytes with the published shapes. */
export const readAdminCampaignsBaseline = Effect.runSync(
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
