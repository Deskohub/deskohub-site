import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import {
  resolveWorkspaceCallbackOrigin,
  resolveWorkspaceDeploymentHosts,
} from "@deskohub/workspace-domain/shared/deployment/workspace-url";
import { Config, Effect } from "effect";
import { deploymentStageConfig } from "./deployment-stage.config";

/** The host settings that locate a running Workspace deployment. */
type WorkspaceHostSettings = Parameters<
  typeof resolveWorkspaceDeploymentHosts
>[0] & {
  readonly VERCEL_ENV: DeploymentStage;
};

/**
 * Resolves the callback origin of the deployment the host settings describe,
 * synchronously, for callers such as the proxy that must not start an Effect
 * runtime.
 */
export const resolveWorkspaceHostCallbackOrigin = (
  settings: WorkspaceHostSettings
) => {
  const { deploymentUrl, productionUrl } =
    resolveWorkspaceDeploymentHosts(settings);
  return resolveWorkspaceCallbackOrigin({
    deploymentEnvironment: settings.VERCEL_ENV,
    deploymentUrl,
    productionUrl,
  });
};

const optionalHostSetting = (name: string) =>
  Config.String(name).pipe(Config.withDefault(""));

/** The callback origin of the running deployment, read from its config. */
export const workspaceCallbackOriginConfig = Effect.gen(function* () {
  const deploymentEnvironment = yield* deploymentStageConfig;
  const { deploymentUrl, productionUrl } = resolveWorkspaceDeploymentHosts({
    WORKSPACE_PUBLIC_ORIGIN: yield* optionalHostSetting(
      "WORKSPACE_PUBLIC_ORIGIN"
    ),
    VERCEL_URL: yield* optionalHostSetting("VERCEL_URL"),
    VERCEL_PROJECT_PRODUCTION_URL: yield* optionalHostSetting(
      "VERCEL_PROJECT_PRODUCTION_URL"
    ),
  });
  return yield* Effect.fromResult(
    resolveWorkspaceCallbackOrigin({
      deploymentEnvironment,
      deploymentUrl,
      productionUrl,
    })
  );
});
