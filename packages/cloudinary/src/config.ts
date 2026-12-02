import { Context, Effect, Layer } from "effect";
import { CloudinaryConfigError } from "./errors";

export interface CloudinaryConfig {
  readonly cloudName: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly defaultPageSize?: number;
  readonly serviceName?: string;
  readonly timestampToleranceSeconds?: number;
}

export class CloudinaryRuntimeConfig extends Context.Service<
  CloudinaryRuntimeConfig,
  CloudinaryConfig
>()("@deskohub/cloudinary/CloudinaryRuntimeConfig") {}

export const makeCloudinaryRuntimeConfigLayer = (config: CloudinaryConfig) =>
  Layer.succeed(CloudinaryRuntimeConfig, config);

export function validateCloudinaryRuntimeConfig(config: CloudinaryConfig) {
  for (const field of ["cloudName", "apiKey", "apiSecret"] as const) {
    if (!config[field].trim()) {
      return Effect.fail(
        new CloudinaryConfigError({
          message: `Cloudinary ${field} is required`,
        })
      );
    }
  }

  return Effect.succeed(config);
}
