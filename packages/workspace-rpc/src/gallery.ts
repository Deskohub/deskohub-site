import {
  CloudinaryAssetSchema,
  SearchOptionsSchema,
} from "@deskohub/cloudinary/schema";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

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
  options: SearchOptionsSchema,
});

export class GalleryUnavailable extends Schema.TaggedError<GalleryUnavailable>()(
  "GalleryUnavailable",
  {}
) {}

export class GalleryRpcs extends RpcGroup.make(
  Rpc.make("Gallery.images", {
    payload: GalleryImagesRequest,
    success: Schema.Array(CloudinaryAssetSchema),
    error: GalleryUnavailable,
  })
).middleware(CallerContext) {}
