import { IgloohomeRuntimeConfig, IgloohomeService } from "@deskohub/igloohome";
import { Effect, Layer, Schema } from "effect";
import { FixtureIgloohome } from "../../container-igloohome";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { readEnvSchema } from "../../env/env-schema-config";
import { igloohomeEnvSchema } from "../../env/workspace-env.schema";

const decodeCredential = Schema.decodeUnknownEffect(Schema.NonEmptyString);

const IgloohomeConfiguration = Layer.effect(
  IgloohomeRuntimeConfig,
  Effect.gen(function* () {
    const env = yield* readEnvSchema(igloohomeEnvSchema);
    return IgloohomeRuntimeConfig.of({
      apiUrl: env.IGLOOHOME_API_URL,
      authUrl: env.IGLOOHOME_AUTH_URL,
      clientId: yield* decodeCredential(env.IGLOOHOME_CLIENT_ID),
      clientSecret: yield* decodeCredential(env.IGLOOHOME_CLIENT_SECRET),
      apiTimeout: env.IGLOOHOME_API_TIMEOUT,
    });
  }).pipe(Effect.orDie)
);

/** The live Igloohome client in production, and a fixture elsewhere. */
export const WorkspaceIgloohomeLayer = Layer.unwrap(
  deploymentStageConfig.pipe(
    Effect.orDie,
    Effect.map((stage) =>
      stage === "production"
        ? IgloohomeService.Live.pipe(Layer.provide(IgloohomeConfiguration))
        : FixtureIgloohome
    )
  )
);
