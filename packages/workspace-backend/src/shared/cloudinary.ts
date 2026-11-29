import {
  type CloudinaryConfig,
  CloudinaryService,
  makeCloudinaryRuntimeConfigLayer,
} from "@deskohub/cloudinary/runtime";
import { Layer } from "effect";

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
