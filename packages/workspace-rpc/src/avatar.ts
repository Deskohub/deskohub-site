import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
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

/** Authenticate the API host before CallerContext reads the customer's session. */
export class RequireAvatarHost extends RpcMiddleware.Service<RequireAvatarHost>()(
  "@deskohub/workspace-rpc/RequireAvatarHost",
  { error: AccountAccessRefused }
) {}

export class AvatarRpcs extends RpcGroup.make(
  Rpc.make("Avatar.prepareUpload", {
    payload: {},
    success: AvatarUploadTicket,
    error: AvatarError,
  }).middleware(RequireCustomer),
  Rpc.make("Avatar.commitUpload", {
    payload: AvatarCommitRequest,
    success: Mutation(AvatarCommitOutcome),
    error: AvatarError,
  }).middleware(RequireCustomer),
  Rpc.make("Avatar.remove", {
    payload: {},
    success: Mutation(AvatarRemoveOutcome),
    error: AvatarError,
  }).middleware(RequireCustomer)
)
  .middleware(CallerContext)
  .middleware(RequireAvatarHost) {}
