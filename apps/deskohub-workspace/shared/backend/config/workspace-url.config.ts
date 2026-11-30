import {
  getWorkspaceCallbackOrigin,
  resolveWorkspaceCallbackOrigin,
  resolveWorkspaceDeploymentHosts,
  WorkspaceUrlConfigError,
} from "@deskohub/workspace-domain/shared/deployment/workspace-url";
import { Effect } from "effect";
import { env } from "@/env";

export {
  getWorkspaceCallbackOrigin,
  resolveWorkspaceDeploymentHosts,
  WorkspaceUrlConfigError,
};

/** The hosts of the running deployment. */
export const workspaceDeploymentHosts = () =>
  resolveWorkspaceDeploymentHosts(env);

/**
 * Resolves the callback origin of the running deployment synchronously, for
 * callers such as the proxy that must not start an Effect runtime.
 */
export const resolveWorkspaceRuntimeCallbackOrigin = () => {
  const { deploymentUrl, productionUrl } = workspaceDeploymentHosts();
  return resolveWorkspaceCallbackOrigin({
    deploymentEnvironment: env.VERCEL_ENV,
    deploymentUrl,
    productionUrl,
  });
};

export const getWorkspaceRuntimeCallbackOrigin: Effect.Effect<
  URL,
  WorkspaceUrlConfigError
> = Effect.suspend(() =>
  Effect.fromResult(resolveWorkspaceRuntimeCallbackOrigin())
);
