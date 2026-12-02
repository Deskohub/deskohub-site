import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import { deploymentStageConfig } from "../../shared/deployment/deployment-stage.config";
import { readEnvSchema } from "../../shared/env/env-schema-config";
import { analyticsWarehouseEnvSchema } from "../../shared/env/workspace-env.schema";

interface IDotyposCustomerSourceAccess {
  /** The token PostHog must present, or none while the source is disabled. */
  readonly token: Option.Option<Redacted.Redacted<string>>;
}

export class DotyposCustomerSourceAccess extends Context.Service<
  DotyposCustomerSourceAccess,
  IDotyposCustomerSourceAccess
>()("DotyposCustomerSourceAccess") {
  /**
   * Reads the token and the deployment stage (`WORKSPACE_DEPLOYMENT_STAGE`,
   * else `VERCEL_ENV`) on each build, so a host without them still starts.
   */
  static FromConfig = Layer.effect(
    this,
    Effect.all({
      deploymentStage: deploymentStageConfig,
      env: readEnvSchema(analyticsWarehouseEnvSchema),
    }).pipe(
      Effect.map(({ deploymentStage, env }) => ({
        token: resolveDotyposCustomerSourceToken({
          deploymentStage,
          configuredToken: env.ANALYTICS_WAREHOUSE_SOURCE_TOKEN,
        }),
      }))
    )
  );
}

/**
 * Real customer data leaves only production. Preview and development
 * deployments run unreviewed branches, so they keep the source disabled even
 * when a token reaches their environment by mistake.
 */
export const resolveDotyposCustomerSourceToken = (input: {
  readonly deploymentStage: DeploymentStage;
  readonly configuredToken: string | undefined;
}): Option.Option<Redacted.Redacted<string>> =>
  input.deploymentStage === "production" && input.configuredToken
    ? Option.some(Redacted.make(input.configuredToken))
    : Option.none();
