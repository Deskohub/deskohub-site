import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

const localizedContextFields = ["alt", "caption", "detail"] as const;

const localizedContextKeys = localizedContextFields.flatMap((field) => [
  field,
  ...supportedLocales.map((locale) => `${field}-${locale}` as const),
]);

const LocalizedContextSchema = Schema.Record(
  Schema.Literals(localizedContextKeys),
  Schema.optional(Schema.String)
);

const GalleryAsset = Schema.Struct({
  public_id: Schema.NonEmptyString.pipe(Schema.brand("CloudinaryPublicId")),
  /**
   * The provider's immutable asset identity. Unlike `public_id`, it survives
   * renames, so callers can verify that the asset now living at a public ID
   * is really the one they put there.
   */
  asset_id: Schema.optional(Schema.NonEmptyString),
  secure_url: Schema.String,
  url: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
  format: Schema.String,
  resource_type: Schema.String,
  version: Schema.optional(Schema.Finite),
  created_at: Schema.String,
  folder: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  context: Schema.optional(
    Schema.Struct({
      custom: Schema.optional(LocalizedContextSchema),
    })
  ),
});

const GallerySearchOptions = Schema.Struct({
  maxResults: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  sortBy: Schema.optional(
    Schema.Literals(["created_at", "updated_at", "public_id"])
  ),
  sortDirection: Schema.optional(Schema.Literals(["asc", "desc"])),
});

const galleryTags = [
  "Workspace gallery",
  "workspace",
  "gallery",
  "landing-carousel",
  "meeting-room-gallery",
  "meeting-room-hero",
  "ttrpg-room",
  "ttrpg-room-bar",
  "ttrpg-room-workspace",
] as const;

const GalleryTagTerm = Schema.Literals([
  ...galleryTags,
  ...galleryTags.map((tag) => `!${tag}` as const),
]);

export type GalleryTagTerm = typeof GalleryTagTerm.Type;

export const GalleryImagesRequest = Schema.Struct({
  expression: Schema.Array(Schema.Array(GalleryTagTerm)),
  options: GallerySearchOptions,
});

export class GalleryUnavailable extends Schema.TaggedError<GalleryUnavailable>()(
  "GalleryUnavailable",
  {}
) {}

export class GalleryRpcs extends RpcGroup.make(
  Rpc.make("Gallery.images", {
    payload: GalleryImagesRequest,
    success: Schema.Array(GalleryAsset),
    error: GalleryUnavailable,
  })
).middleware(CallerContext) {}
