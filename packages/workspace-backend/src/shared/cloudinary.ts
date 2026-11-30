import {
  type CloudinaryConfig,
  CloudinaryService,
  makeCloudinaryRuntimeConfigLayer,
} from "@deskohub/cloudinary/runtime";
import { Config, Effect, Layer, Redacted } from "effect";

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

/** The Workspace media account, read from the container's configuration. */
export const WorkspaceCloudinaryFromConfig = Layer.unwrap(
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
