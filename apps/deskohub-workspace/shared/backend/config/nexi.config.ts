import {
  getNexiRequestWorstCaseDuration,
  NexiRuntimeConfig,
  NexiService,
} from "@deskohub/nexi";
import { getNexiRequestTimeoutMilliseconds } from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-request-timeout";
import { Duration, Layer } from "effect";
import { env } from "@/env";
import type { DeploymentEnvironment } from "@/shared/deployment/deployment-stage";

export { getNexiRequestTimeoutMilliseconds };

/** The per-request Nexi timeout of this deployment. */
export const nexiRequestTimeout = Duration.millis(
  getNexiRequestTimeoutMilliseconds(env.VERCEL_ENV)
);

/**
 * The longest a retried Nexi request of this deployment can take when every
 * attempt times out.
 */
export const nexiRequestWorstCaseDuration =
  getNexiRequestWorstCaseDuration(nexiRequestTimeout);

export const makeWorkspaceNexiLayer = (
  deploymentEnvironment: DeploymentEnvironment
) =>
  NexiService.Live.pipe(
    Layer.provide(
      Layer.succeed(NexiRuntimeConfig, {
        baseUrl: env.NEXI_API_ORIGIN,
        apiKey: env.NEXI_API_KEY,
        apiTimeout: getNexiRequestTimeoutMilliseconds(deploymentEnvironment),
      })
    )
  );

export const WorkspaceNexiLayer = makeWorkspaceNexiLayer(env.VERCEL_ENV);
