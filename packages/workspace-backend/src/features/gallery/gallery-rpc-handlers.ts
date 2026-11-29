import {
  GalleryRpcs,
  GalleryUnavailable,
} from "@deskohub/workspace-rpc/gallery";
import { Config, Effect, Layer, Redacted } from "effect";
import { makeWorkspaceCloudinaryLayer } from "../../shared/cloudinary";
import { readGalleryImages } from "./gallery-images";

const cloudinary = Layer.unwrap(
  Config.all({
    cloudName: Config.String("NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME"),
    apiKey: Config.Redacted("CLOUDINARY_API_KEY"),
    apiSecret: Config.Redacted("CLOUDINARY_API_SECRET"),
  }).pipe(
    Effect.map(({ cloudName, apiKey, apiSecret }) =>
      makeWorkspaceCloudinaryLayer({
        cloudName,
        apiKey: Redacted.value(apiKey),
        apiSecret: Redacted.value(apiSecret),
      })
    )
  )
);

export const GalleryRpcHandlers = GalleryRpcs.toLayer({
  "Gallery.images": (payload) =>
    readGalleryImages(payload).pipe(
      Effect.provide(cloudinary),
      Effect.mapError(() => new GalleryUnavailable())
    ),
});
