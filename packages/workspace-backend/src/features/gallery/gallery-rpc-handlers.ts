import {
  GalleryRpcs,
  GalleryUnavailable,
} from "@deskohub/workspace-rpc/gallery";
import { Effect } from "effect";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { readGalleryImages } from "./gallery-images";

export const GalleryRpcHandlers = GalleryRpcs.toLayer({
  "Gallery.images": (payload) =>
    readGalleryImages(payload).pipe(
      Effect.provide(WorkspaceCloudinaryFromConfig),
      // The caller only learns the gallery is unavailable, so the cause,
      // including missing Cloudinary configuration, is logged here.
      Effect.tapCause((cause) =>
        Effect.logWarning("Gallery images unavailable", cause)
      ),
      Effect.mapError(() => new GalleryUnavailable())
    ),
});
