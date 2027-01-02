import {
  type CloudinaryConfig,
  CloudinaryService,
  makeCloudinaryRuntimeConfigLayer,
} from "@deskohub/cloudinary/runtime";
import { Config, Effect, Layer, Redacted } from "effect";
import { withPreviewExternalProvider } from "./preview-external-providers";

export { CloudinaryService };

export const makeWorkspaceCloudinaryLayer = (
  config: Pick<CloudinaryConfig, "cloudName" | "apiKey" | "apiSecret">
) =>
  CloudinaryService.Live.pipe(
    Layer.provide(
      makeCloudinaryRuntimeConfigLayer({
        ...config,
        defaultPageSize: 60,
        serviceName: "workspace",
      })
    )
  );

const ordinaryWorkspaceCloudinary = Layer.unwrap(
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

/**
 * The Workspace media account. Ordinary hosts read the container's Cloudinary
 * configuration; installed preview API hosts resolve exclusively from their
 * verified `PreviewExternalProviders` layer and fail closed otherwise.
 */
export const WorkspaceCloudinaryFromConfig = withPreviewExternalProvider(
  "cloudinary",
  ordinaryWorkspaceCloudinary
);
