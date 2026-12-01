import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import {
  resolveWorkspaceCallbackOrigin,
  resolveWorkspaceDeploymentHosts,
} from "@deskohub/workspace-domain/shared/deployment/workspace-url";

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
