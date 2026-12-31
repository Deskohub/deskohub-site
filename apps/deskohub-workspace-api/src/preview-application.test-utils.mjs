import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { loadCampaignSigningKeys } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-signing-keys";
import { signCampaignUnsubscribeToken } from "@deskohub/workspace-backend/features/email-campaigns/campaign-unsubscribe-token";
import {
  decodePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { applicationRpcRoutes } from "./application-rpc.ts";
import { resolvePreviewFeatureFlags } from "./preview-release-settings.test-utils.ts";
import { previewServiceHost } from "./preview-service-host.ts";
import { publishedRuntime } from "./preview-task-worker.test-utils.mjs";

// Test fixtures sign in synthetic customers and issue campaign links with
// the account configuration from this PR's simulated Cloud Run revision.
export function previewAccountConfig(api, resources) {
  const settings = decodePreviewApplicationSettings(
    api[previewApplicationSettingsVariable],
    resources.environment_id
  );
  if (!settings) throw new Error("Missing preview application settings");
  return { BETTER_AUTH_SECRETS: settings.BETTER_AUTH_SECRETS };
}

// Exercise the application from the controller record and its actual API
// revision. The frontend receives only its own deployment data.
export async function publishedApplication(
  mock,
  options,
  installation,
  settings = {}
) {
  const { expected, record, env, databaseUrl, runtime, resources } =
    await publishedRuntime(mock, options, installation);
  const api = runtime("api");
  const signingKeys = await Effect.runPromise(
    loadCampaignSigningKeys("unsubscribe-token").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord(previewAccountConfig(api, resources))
        )
      )
    )
  );
  const apiRoutes = applicationRpcRoutes(
    Layer.succeed(AgentToolViewDocuments, new Map())
  );
  const featureFlags = resolvePreviewFeatureFlags(settings, record);
  const routes = previewServiceHost({
    role: "api",
    databaseUrl,
    apiRoutes,
    env: api,
    ...(featureFlags ? { featureFlags } : {}),
  });
  return {
    ...HttpRouter.toWebHandler(routes, { disableLogger: true }),
    expected,
    featureFlags,
    frontend: { binding: record, env, databaseUrl },
    signUnsubscribeToken: (recipient) =>
      Effect.runPromise(signCampaignUnsubscribeToken(signingKeys, recipient)),
  };
}
