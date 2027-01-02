import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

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

export const MobileManifestRequest = Schema.Struct({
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

/** The request headers a manifest request forwards, by lowercase name. */
export const mobileManifestHeaders: readonly string[] = Object.keys(
  MobileManifestRequest.fields.headers.fields
);

export const MobilePublishRequest = Schema.Struct({
  authorization: Schema.NullOr(Schema.String),
  body: Schema.String,
});

export class MobileUnavailable extends Schema.TaggedError<MobileUnavailable>()(
  "MobileUnavailable",
  {}
) {}

export class MobileUpdateRejected extends Schema.TaggedError<MobileUpdateRejected>()(
  "MobileUpdateRejected",
  {
    statusCode: Schema.Int,
    publicMessage: Schema.String,
    code: Schema.optional(Schema.String),
  }
) {}

export class MobileRpcs extends RpcGroup.make(
  Rpc.make("Mobile.latestAndroidRelease", {
    success: Schema.NullOr(AndroidRelease),
    error: MobileUnavailable,
  }),
  Rpc.make("Mobile.androidReleaseVersions", {
    success: Schema.Array(Schema.String),
    error: MobileUnavailable,
  }),
  Rpc.make("Mobile.androidRelease", {
    payload: { versionName: Schema.String },
    success: Schema.NullOr(AndroidRelease),
    error: MobileUnavailable,
  }),
  Rpc.make("Mobile.manifest", {
    payload: MobileManifestRequest,
    success: Schema.Struct({
      body: Schema.String,
      headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    }),
    error: MobileUpdateRejected,
  }),
  Rpc.make("Mobile.publish", {
    payload: MobilePublishRequest,
    success: Mutation(Schema.Literals(["published", "already-published"])),
    error: MobileUpdateRejected,
  })
).middleware(CallerContext) {}
