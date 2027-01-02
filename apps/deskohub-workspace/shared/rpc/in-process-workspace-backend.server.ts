import "server-only";

import { applicationRpcRoutes } from "@deskohub/workspace-backend/application-rpc";
import { workspaceRpcOptions } from "@deskohub/workspace-backend/application-rpc-options";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { workspaceAuthServices } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { CampaignUnsubscribeService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-unsubscribe.service";
import { HostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/host-feature-flag-sources";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { ConfigProvider, Layer } from "effect";
import { env } from "@/env";
import {
  auth,
  customerMcpResource,
} from "@/features/account/server/auth.server";
import { BundledAgentToolViewDocuments } from "@/features/agent-tools/agent-tool-view-documents";
import { InProcessQueuePublisher } from "@/shared/backend/queue/in-process-queue-publisher";
import { toWorkspaceWebHandler } from "@/shared/backend/workspace-effect";
import {
  ForwardedRequestOnly,
  provideToRoutes,
} from "./forwarded-request-only.server";

const deployment = new URL(customerMcpResource);

/** The website's Better Auth reads its base URL from each request's host. */
const withDeploymentHost = (headers: Headers) => {
  const completed = new Headers(headers);
  completed.set("host", deployment.host);
  return completed;
};

const WebsiteSignIn = Layer.effectContext(
  workspaceAuthServices({
    auth,
    publicOrigin: deployment.origin,
    mcpResource: customerMcpResource,
    callerHeaders: withDeploymentHost,
  })
);

/**
 * The website's own queue, flag sources, sign-in, and database pool, so
 * serving the backend opens no second pool and Vercel still waits for the
 * connections it borrows.
 */
const WebsiteBackendHost = Layer.mergeAll(
  BundledAgentToolViewDocuments,
  CampaignUnsubscribeService.Configured,
  InProcessQueuePublisher,
  Layer.succeed(HostFeatureFlagSources, () =>
    import(
      "@/features/feature-flags/backend/workspace-feature-flag-sources.server"
    ).then(({ nextServerFeatureFlagSources }) => nextServerFeatureFlagSources)
  ),
  ReviewAccounts.Default,
  WebsiteSignIn
).pipe(
  Layer.provideMerge(
    Layer.merge(
      WorkspaceDatabase.Default,
      WorkspaceDatabaseAdvisoryLock.Default
    )
  )
);

/** The settings a Cloud Run revision names and Vercel derives. */
const DeploymentSettings = ConfigProvider.layerAdd(
  ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: env.VERCEL_ENV,
    WORKSPACE_PUBLIC_ORIGIN: deployment.origin,
  })
);

const serve = toWorkspaceWebHandler(
  applicationRpcRoutes(WebsiteBackendHost)(workspaceRpcOptions.path).pipe(
    provideToRoutes(Layer.merge(DeploymentSettings, ForwardedRequestOnly))
  )
);

let started: Promise<Response> | undefined;

/**
 * Serves the Workspace backend inside the website, through the handlers,
 * serialization and middleware the Workspace API uses. Only
 * `WorkspaceRpcConnection` may load it, where no backend origin is configured
 * outside production; production builds replace this module.
 *
 * A handler builds on its first request, so one that matches no route starts
 * the backend before the first call's deadline begins.
 */
export const startInProcessWorkspaceBackend = async () => {
  started ??= serve(new Request("http://in-process.invalid/"));
  await started;
  return serve;
};
