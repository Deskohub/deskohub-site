// The initial deployed contract uses Effect 4.1.4. Keep its reader on the
// baseline Effect version even when the main workspace upgrades Effect.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";

const Request = Schema.Struct({ token: Schema.String });
const CapabilityRequest = Schema.Struct({
  kind: Schema.Literals(["reservation-access", "invitation", "unlimited-pass"]),
  token: Schema.String,
  locale: Schema.Literals([
    "en-US",
    "cs-CZ",
    "de-DE",
    "uk-UA",
    "sk-SK",
    "vi-VN",
    "hi-IN",
  ]),
  orderId: Schema.String,
});
const CapabilitySuccess = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  httpOnly: Schema.Literal(true),
  maxAge: Schema.Int,
  path: Schema.Literal("/"),
  sameSite: Schema.Literal("lax"),
  secure: Schema.Literal(true),
  expiresAt: Schema.optionalKey(Schema.Int),
});
const CapabilityRejected = Schema.TaggedStruct(
  "CapabilityExchangeRejected",
  {}
);
const OpenSuccess = Schema.Struct({ accessToken: Schema.NonEmptyString });
const OneClickSuccess = Schema.Literals(["withdrawn", "unchanged"]);
const Rejected = Schema.TaggedStruct("CampaignUnsubscribeRejected", {});
const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

export const readBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;

    return (
      tag: string,
      kind:
        | "request-payload"
        | "success"
        | "rejected"
        | "invalid-caller"
        | "request-frame"
        | "exit-frame",
      bytes: Uint8Array
    ): unknown => {
      const decode = <
        S extends Schema.Top & { readonly DecodingServices: never },
      >(
        schema: S
      ) => Schema.decodeUnknownSync(codecFor(schema));

      const isCapability = tag === "Capabilities.exchange";
      const request = isCapability ? CapabilityRequest : Request;
      const rejected = isCapability ? CapabilityRejected : Rejected;
      const failure = Schema.Union([rejected, InvalidCaller]);
      const emailSuccess =
        tag === "EmailPreferences.openPreferences"
          ? OpenSuccess
          : OneClickSuccess;
      const success = isCapability ? CapabilitySuccess : emailSuccess;
      switch (kind) {
        case "request-payload":
          return decode(request)(bytes);
        case "success":
          return decode(success)(bytes);
        case "rejected":
          return decode(rejected)(bytes);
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
            return { ...message, payload: decode(request)(message.payload) };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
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

const CacheTag = Schema.String;
const CacheMutation = Schema.Struct({
  result: Schema.Boolean,
  invalidated: Schema.Array(CacheTag),
});

export const readCacheBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor } = yield* RpcSerialization.RpcSerialization;
    return (kind: "WorkspaceCacheTag" | "Mutation", bytes: Uint8Array) =>
      kind === "WorkspaceCacheTag"
        ? Schema.decodeSync(codecFor(CacheTag))(bytes)
        : Schema.decodeSync(codecFor(CacheMutation))(bytes);
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
