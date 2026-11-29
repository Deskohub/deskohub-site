import { IgloohomeRuntimeConfig, IgloohomeService } from "@deskohub/igloohome";
import { FixtureIgloohome } from "@deskohub/workspace-backend/shared/container-igloohome";
import { Layer, Schema } from "effect";
import { env } from "@/env";

const productionService = () =>
  IgloohomeService.Live.pipe(
    Layer.provide(
      Layer.succeed(
        IgloohomeRuntimeConfig,
        IgloohomeRuntimeConfig.of({
          apiUrl: env.IGLOOHOME_API_URL,
          authUrl: env.IGLOOHOME_AUTH_URL,
          clientId: Schema.decodeUnknownSync(Schema.NonEmptyString)(
            env.IGLOOHOME_CLIENT_ID
          ),
          clientSecret: Schema.decodeUnknownSync(Schema.NonEmptyString)(
            env.IGLOOHOME_CLIENT_SECRET
          ),
          apiTimeout: env.IGLOOHOME_API_TIMEOUT,
        })
      )
    )
  );

export const WorkspaceIgloohomeLayer =
  env.VERCEL_ENV === "production" ? productionService() : FixtureIgloohome;
