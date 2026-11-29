import { getGalleryImages } from "@deskohub/cloudinary/runtime";
import type { GalleryImagesRequest } from "@deskohub/workspace-rpc/gallery";
import { Effect } from "effect";

export const readGalleryImages = ({
  expression,
  options,
}: typeof GalleryImagesRequest.Type) =>
  expression.length === 0 ||
  expression.some((group) => !group.some((tag) => !tag.startsWith("!")))
    ? Effect.succeed([])
    : getGalleryImages(expression, options);
