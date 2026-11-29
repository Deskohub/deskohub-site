// Mobile contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const AndroidRelease = Schema.Struct({
  versionName: Schema.String,
  versionCode: Schema.Int,
  apkUrl: Schema.String,
  apkSizeBytes: Schema.Int,
  apkSha256: Schema.String,
  certificateSha256: Schema.String,
  publishedAt: Schema.String,
  releaseUrl: Schema.String,
});

const MobileManifestRequest = Schema.Struct({
  headers: Schema.Struct({
    accept: Schema.optional(Schema.String),
    "expo-protocol-version": Schema.optional(Schema.String),
    "expo-platform": Schema.optional(Schema.String),
    "expo-runtime-version": Schema.optional(Schema.String),
    "expo-current-update-id": Schema.optional(Schema.String),
    "expo-expect-signature": Schema.optional(Schema.String),
  }),
  platform: Schema.NullOr(Schema.String),
  runtimeVersion: Schema.NullOr(Schema.String),
});

const MobilePublishRequest = Schema.Struct({
  authorization: Schema.NullOr(Schema.String),
  body: Schema.String,
});

const unavailable = Schema.TaggedStruct("MobileUnavailable", {});
const rejected = Schema.TaggedStruct("MobileUpdateRejected", {
  statusCode: Schema.Int,
  publicMessage: Schema.String,
  code: Schema.optional(Schema.String),
});
const schemasFor = (tag: string) => {
  switch (tag) {
    case "Mobile.latestAndroidRelease":
      return {
        request: Schema.Void,
        success: Schema.NullOr(AndroidRelease),
        error: unavailable,
      };
    case "Mobile.androidReleaseVersions":
      return {
        request: Schema.Void,
        success: Schema.Array(Schema.String),
        error: unavailable,
      };
    case "Mobile.androidRelease":
      return {
        request: Schema.Struct({ versionName: Schema.String }),
        success: Schema.NullOr(AndroidRelease),
        error: unavailable,
      };
    case "Mobile.manifest":
      return {
        request: MobileManifestRequest,
        success: Schema.Struct({
          body: Schema.String,
          headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
        }),
        error: rejected,
      };
    case "Mobile.publish":
      return {
        request: MobilePublishRequest,
        success: Schema.Struct({
          result: Schema.Literals(["published", "already-published"]),
          invalidated: Schema.Array(Schema.String),
        }),
        error: rejected,
      };
    default:
      throw new Error(`Unknown Mobile RPC: ${tag}`);
  }
};

export const readMobileBaseline = Effect.runSync(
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
