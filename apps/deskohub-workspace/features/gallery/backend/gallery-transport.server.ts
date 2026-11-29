import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { readGalleryImages } from "@deskohub/workspace-backend/features/gallery/gallery-images";
import type { GalleryImagesRequest } from "@deskohub/workspace-rpc/gallery";
import { Effect } from "effect";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";
import { galleryBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

export const readGalleryImagesWithTransport = Effect.fnUntraced(function* (
  payload: typeof GalleryImagesRequest.Type
) {
  const { transport, preview } = yield* galleryBackend;
  if (transport === "local") {
    return yield* readGalleryImages(payload).pipe(
      Effect.provide(WorkspaceCloudinaryLayer)
    );
  }

  return yield* withWorkspaceRpcClient(
    RequestCaller.public(baseLocale),
    preview,
    (client) => client.galleryImages(payload)
  );
});
