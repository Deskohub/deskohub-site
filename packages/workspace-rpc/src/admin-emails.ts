import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

/**
 * The backend can't sign an email image upload: its Cloudinary account or
 * its deployment stage, which picks the image folder, isn't configured.
 */
export class AdminEmailImageUploadUnavailable extends Schema.TaggedError<AdminEmailImageUploadUnavailable>()(
  "AdminEmailImageUploadUnavailable",
  {}
) {}

/** The reusable email is missing or archived. */
export class AdminEmailNotFound extends Schema.TaggedError<AdminEmailNotFound>()(
  "AdminEmailNotFound",
  {}
) {}

/** The draft can't be published: it is unfinished or shows a disallowed image. */
export class AdminEmailPublicationInvalid extends Schema.TaggedError<AdminEmailPublicationInvalid>()(
  "AdminEmailPublicationInvalid",
  {}
) {}

/** The backend couldn't read, write, or render the email library. */
export class AdminEmailsUnavailable extends Schema.TaggedError<AdminEmailsUnavailable>()(
  "AdminEmailsUnavailable",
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

const EmailLocale = Schema.Literals(supportedLocales);

const EmailId = Schema.NonEmptyString;

/**
 * An email draft in the admin API's encoded `EmailDraft` form. Each end
 * decodes it with that schema, which the contract can't import, so the wire
 * carries it as JSON.
 */
const EncodedEmailDraft = Schema.Json;

/** A value the host prepared for a preview, as the admin API snapshots it. */
const EmailValueSnapshot = Schema.Union([
  Schema.TaggedStruct("Resolved", {
    value: Schema.Json,
    formats: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Literals([
          "instant",
          "date",
          "reservation-family",
          "reservation-purpose",
          "reservation-status-group",
          "withdrawal-settlement",
          "payment-state",
          "refund-state",
          "promotion-claim-state",
          "amount",
          "basis-points",
        ])
      )
    ),
  }),
  Schema.TaggedStruct("Fallback", { text: Schema.String }),
]);

/** One reusable email in the library list. */
export const ReusableEmailEntry = Schema.Struct({
  emailId: EmailId,
  title: Schema.String,
  publishedVersion: Schema.NullOr(Schema.Number),
});

/** A reusable email as its editor opens it. */
export const ReusableEmail = Schema.Struct({
  emailId: EmailId,
  title: Schema.String,
  draft: EncodedEmailDraft,
  publishedVersion: Schema.NullOr(Schema.Number),
  publishedImageSources: Schema.Array(Schema.String),
  discounts: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String })
  ),
  imageCloudName: Schema.optionalKey(Schema.String),
});

export const ReusableEmailLookup = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("found"), email: ReusableEmail }),
  Schema.Struct({ kind: Schema.Literal("missing") }),
]);

export const ReusableEmailRequest = Schema.Struct({
  emailId: EmailId,
  locale: EmailLocale,
});

export const CreateReusableEmailRequest = Schema.Struct({
  title: Schema.NonEmptyString,
});

export const WriteReusableEmailRequest = Schema.Struct({
  emailId: EmailId,
  draft: EncodedEmailDraft,
  publish: Schema.Boolean,
});

export const EmailDraftPreviewRequest = Schema.Struct({
  draft: EncodedEmailDraft,
  locale: EmailLocale,
  values: Schema.optionalKey(Schema.Record(Schema.String, EmailValueSnapshot)),
  omittedFields: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const EmailDraftPreview = Schema.Struct({
  subject: Schema.String,
  html: Schema.String,
});

/**
 * Email administration. Signing an upload and rendering a preview write
 * nothing, so they answer plainly; library writes answer as mutations.
 */
export class AdminEmailsRpcs extends RpcGroup.make(
  Rpc.make("AdminEmails.authorizeImageUpload", {
    success: EmailImageUploadAuthorization,
    error: AdminEmailImageUploadUnavailable,
  }),
  Rpc.make("AdminEmails.listLibrary", {
    success: Schema.Array(ReusableEmailEntry),
    error: AdminEmailsUnavailable,
  }),
  Rpc.make("AdminEmails.getReusableEmail", {
    payload: ReusableEmailRequest,
    success: ReusableEmailLookup,
    error: AdminEmailsUnavailable,
  }),
  Rpc.make("AdminEmails.createReusableEmail", {
    payload: CreateReusableEmailRequest,
    success: Mutation(Schema.Struct({ emailId: EmailId })),
    error: AdminEmailsUnavailable,
  }),
  Rpc.make("AdminEmails.writeReusableEmail", {
    payload: WriteReusableEmailRequest,
    success: Mutation(
      Schema.Struct({ publishedVersion: Schema.NullOr(Schema.Number) })
    ),
    error: Schema.Union([
      AdminEmailNotFound,
      AdminEmailPublicationInvalid,
      AdminEmailsUnavailable,
    ]),
  }),
  Rpc.make("AdminEmails.previewDraft", {
    payload: EmailDraftPreviewRequest,
    success: EmailDraftPreview,
    error: AdminEmailsUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
