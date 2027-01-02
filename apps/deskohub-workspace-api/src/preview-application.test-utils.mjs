import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { applicationRpcRoutes } from "@deskohub/workspace-backend/application-rpc";
import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { loadCampaignSigningKeys } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-signing-keys";
import { signCampaignUnsubscribeToken } from "@deskohub/workspace-backend/features/email-campaigns/campaign-unsubscribe-token";
import {
  decodePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import { ConfigProvider, Effect, Layer } from "effect";
import { resolvePreviewFeatureFlags } from "./preview-release-settings.test-utils.ts";
import {
  installedHandler,
  publishedRuntime,
  simulatedTasks,
} from "./preview-task-worker.test-utils.mjs";

const previewSettings = (api, resources) => {
  const settings = decodePreviewApplicationSettings(
    api[previewApplicationSettingsVariable],
    resources.environment_id
  );
  if (!settings) throw new Error("Missing preview application settings");
  return settings;
};

// Test fixtures sign in synthetic customers and issue campaign links with
// the account configuration from this PR's simulated Cloud Run revision.
export function previewAccountConfig(api, resources) {
  return { BETTER_AUTH_SECRETS: previewSettings(api, resources).BETTER_AUTH_SECRETS };
}

// Exercise the application from the controller record and its actual API
// revision. The frontend receives only its own deployment data.
export async function publishedApplication(
  mock,
  options,
  installation,
  activation = {}
) {
  const { expected, record, env, databaseUrl, runtime, resources } =
    await publishedRuntime(mock, options, installation);
  const { publishTasks = false, external } = activation;
  const featureFlags = resolvePreviewFeatureFlags(activation, record);
  const api = runtime("api");
  const settings = previewSettings(api, resources);
  const signingKeys = await Effect.runPromise(
    loadCampaignSigningKeys("unsubscribe-token").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            BETTER_AUTH_SECRETS: settings.BETTER_AUTH_SECRETS,
          })
        )
      )
    )
  );
  const tasks = publishTasks ? simulatedTasks(resources, {
    rememberNames: true, queues: activation.queues, publisher: "api",
  }) : undefined;
  const tokens = [];
  const publication = tasks && {
    access: {
      get: Effect.sync(() => {
        tokens.push("api");
        return "synthetic";
      }),
      invalidate: () => Effect.void,
    },
    transport: tasks.submit,
  };
  const apiRoutes = applicationRpcRoutes(
    Layer.merge(
      WorkspaceBackendLive,
      Layer.succeed(AgentToolViewDocuments, new Map())
    )
  );
  const server = await installedHandler(
    api,
    { apiRoutes, ...(external && { external }), ...(featureFlags && { featureFlags }) },
    publication,
    publishTasks
  );
  return {
    ...server,
    featureFlags,
    expected,
    frontend: { binding: record, env, databaseUrl },
    ...(tasks && {
      tasks: { submitted: tasks.submitted, take: tasks.take, duplicates: tasks.duplicates, tokens },
    }),
    signUnsubscribeToken: (recipient) =>
      Effect.runPromise(signCampaignUnsubscribeToken(signingKeys, recipient)),
  };
}
