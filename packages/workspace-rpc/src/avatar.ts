import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AccountAccessRefused } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";

/**
 * The avatar feature is off for this request: its release is withheld, or
 * the backend can't tell which avatar namespace its deployment writes to.
 */
export class AvatarUnavailable extends Schema.TaggedError<AvatarUnavailable>()(
  "AvatarUnavailable",
  { reason: Schema.Literals(["withheld", "namespace"]) }
) {}

const AvatarError = Schema.Union([AccountAccessRefused, AvatarUnavailable]);

/**
 * The backend decides the avatar release itself and ignores `released`, which
 * websites from before that still send.
 */
export const AvatarReleaseRequest = Schema.Struct({
  released: Schema.optionalKey(Schema.Boolean),
});

/**
 * A signed browser upload. The browser posts `fields` and the image straight
 * to `url`; no image bytes pass through `/rpc`. `token` names the upload on
 * commit.
 */
const AvatarUploadTicket = Schema.Struct({
  token: Schema.NonEmptyString,
  url: Schema.String,
  fields: Schema.Record(Schema.String, Schema.String),
});

export const AvatarCommitRequest = Schema.Struct({
  released: Schema.optionalKey(Schema.Boolean),
  token: Schema.NonEmptyString,
});

const AvatarView = Schema.Struct({
  url: Schema.String,
  version: Schema.optional(Schema.Finite),
});

const AvatarRejectionReason = Schema.Literals([
  "file-missing",
  "file-too-large",
  "unsupported-format",
  "undecodable-image",
  "image-dimensions-too-large",
]);

const AvatarCommitOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("uploaded"), avatar: AvatarView }),
  Schema.Struct({
    status: Schema.Literal("rejected"),
    reason: AvatarRejectionReason,
  }),
  Schema.Struct({ status: Schema.Literal("retryable") }),
]);

const AvatarRemoveOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("removed") }),
  Schema.Struct({ status: Schema.Literal("retryable") }),
]);

export class AvatarRpcs extends RpcGroup.make(
  Rpc.make("Avatar.prepareUpload", {
    payload: AvatarReleaseRequest,
    success: AvatarUploadTicket,
    error: AvatarError,
  }).middleware(RequireCustomer),
  Rpc.make("Avatar.commitUpload", {
    payload: AvatarCommitRequest,
    success: Mutation(AvatarCommitOutcome),
    error: AvatarError,
  }).middleware(RequireCustomer),
  Rpc.make("Avatar.remove", {
    payload: AvatarReleaseRequest,
    success: Mutation(AvatarRemoveOutcome),
    error: AvatarError,
  }).middleware(RequireCustomer)
).middleware(CallerContext) {}
