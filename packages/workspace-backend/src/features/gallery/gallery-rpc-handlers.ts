import {
  GalleryRpcs,
  GalleryUnavailable,
} from "@deskohub/workspace-rpc/gallery";
import { Effect } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { readGalleryImages } from "./gallery-images";

export const GalleryRpcHandlers = GalleryRpcs.toLayer({
  "Gallery.images": (payload) =>
    readGalleryImages(payload).pipe(
      Effect.provide(WorkspaceCloudinaryFromConfig),
      answerFailure(() => new GalleryUnavailable())
    ),
});
