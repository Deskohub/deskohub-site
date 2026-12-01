import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { resolveVercelPreviewProtectionBypassSecret } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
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

/** A host setting that counts as unset when empty. */
const optionalHostSetting = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => value || undefined)
  );

/** The host settings of the running deployment, read from configuration. */
const workspaceHostSettingsConfig = Effect.gen(function* () {
  return {
    VERCEL_ENV: yield* deploymentStageConfig,
    WORKSPACE_PUBLIC_ORIGIN: yield* optionalHostSetting(
      "WORKSPACE_PUBLIC_ORIGIN"
    ),
    VERCEL_URL: yield* optionalHostSetting("VERCEL_URL"),
    VERCEL_PROJECT_PRODUCTION_URL: yield* optionalHostSetting(
      "VERCEL_PROJECT_PRODUCTION_URL"
    ),
    VERCEL_AUTOMATION_BYPASS_SECRET: yield* optionalHostSetting(
      "VERCEL_AUTOMATION_BYPASS_SECRET"
    ),
  };
}).pipe(Effect.orDie);

/**
 * The callback origin of the running deployment, read from configuration.
 * Unreadable host settings, such as a stage that is not a deployment stage,
 * are a misconfigured host and die.
 */
export const workspaceCallbackOriginConfig = workspaceHostSettingsConfig.pipe(
  Effect.flatMap((settings) =>
    Effect.fromResult(resolveWorkspaceHostCallbackOrigin(settings))
  )
);

/**
 * The Vercel automation bypass secret outside production, where preview
 * protection applies. Unreadable host settings die.
 */
export const vercelPreviewProtectionBypassSecretConfig =
  workspaceHostSettingsConfig.pipe(
    Effect.map((settings) =>
      resolveVercelPreviewProtectionBypassSecret({
        deploymentEnvironment: settings.VERCEL_ENV,
        automationBypassSecret: settings.VERCEL_AUTOMATION_BYPASS_SECRET,
      })
    )
  );
