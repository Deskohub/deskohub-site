import { NexiRuntimeConfig, NexiService } from "@deskohub/nexi";
import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Effect, Layer } from "effect";
import { getNexiRequestTimeoutMilliseconds } from "../../../features/checkout/backend/payment/nexi-request-timeout";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { readEnvSchema } from "../../env/env-schema-config";
import { nexiEnvSchema } from "../../env/workspace-env.schema";

export const makeWorkspaceNexiLayer = (
  deploymentEnvironment: DeploymentEnvironment
) =>
  NexiService.Live.pipe(
    Layer.provide(
      Layer.effect(
        NexiRuntimeConfig,
        readEnvSchema(nexiEnvSchema).pipe(
          Effect.orDie,
          Effect.map((env) => ({
            baseUrl: env.NEXI_API_ORIGIN,
            apiKey: env.NEXI_API_KEY,
            apiTimeout: getNexiRequestTimeoutMilliseconds(
              deploymentEnvironment
            ),
          }))
        )
      )
    )
  );

/** The Nexi client of this deployment's stage. */
export const WorkspaceNexiLayer = Layer.unwrap(
  deploymentStageConfig.pipe(Effect.orDie, Effect.map(makeWorkspaceNexiLayer))
);
