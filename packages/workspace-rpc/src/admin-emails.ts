import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext, RequireAdministrator } from "./caller";

/**
 * The backend can't sign an email image upload: its Cloudinary account or
 * its deployment stage, which picks the image folder, isn't configured.
 */
export class AdminEmailImageUploadUnavailable extends Schema.TaggedError<AdminEmailImageUploadUnavailable>()(
  "AdminEmailImageUploadUnavailable",
  {}
) {}

/**
 * A signed browser upload of one email body image. The browser posts
 * `fields` and the image straight to `url`; no image bytes pass through
 * `/rpc`. Cloudinary stores it as `publicId`, which the body then names.
 */
export const EmailImageUploadAuthorization = Schema.Struct({
  url: Schema.String,
  fields: Schema.Record(Schema.String, Schema.String),
  publicId: Schema.NonEmptyString,
});

/**
 * Email administration. Signing an upload writes nothing, so it answers
 * plainly instead of as a mutation.
 */
export class AdminEmailsRpcs extends RpcGroup.make(
  Rpc.make("AdminEmails.authorizeImageUpload", {
    success: EmailImageUploadAuthorization,
    error: AdminEmailImageUploadUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
