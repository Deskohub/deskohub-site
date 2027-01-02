import "server-only";

import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { HostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/host-feature-flag-sources";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { ConfigProvider, Effect, Layer } from "effect";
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
import { loadInProcessBackend } from "./in-process-backend-modules.server";

const deployment = new URL(customerMcpResource);

/** The website's Better Auth reads its base URL from each request's host. */
const withDeploymentHost = (headers: Headers) => {
  const completed = new Headers(headers);
  completed.set("host", deployment.host);
  return completed;
};

/** The settings a Cloud Run revision names and Vercel derives. */
const DeploymentSettings = ConfigProvider.layerAdd(
  ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: env.VERCEL_ENV,
    WORKSPACE_PUBLIC_ORIGIN: deployment.origin,
  })
);

/**
 * Serves `backend` with the website's own queue, flag sources, sign-in, and
 * database pool, so it opens no second pool and Vercel still waits for the
 * connections it borrows.
 */
const serveBackend = ({
  applicationRpcRoutes,
  AvatarImageLibrary,
  CampaignUnsubscribeService,
  workspaceAuthServices,
  workspaceRpcOptions,
}: Awaited<ReturnType<typeof loadInProcessBackend>>) => {
  const websiteSignIn = Layer.effectContext(
    workspaceAuthServices({
      auth,
      publicOrigin: deployment.origin,
      mcpResource: customerMcpResource,
      callerHeaders: withDeploymentHost,
    })
  );
  const websiteHost = Layer.mergeAll(
    BundledAgentToolViewDocuments,
    CampaignUnsubscribeService.Configured,
    InProcessQueuePublisher,
    Layer.succeed(HostFeatureFlagSources, () =>
      import(
        "@/features/feature-flags/backend/workspace-feature-flag-sources.server"
      ).then(({ nextServerFeatureFlagSources }) => nextServerFeatureFlagSources)
    ),
    ReviewAccounts.Default,
    websiteSignIn
  ).pipe(
    Layer.provideMerge(
      Layer.merge(
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default
      )
    )
  );
  const imageLibrary = Layer.succeed(
    AvatarImageLibrary,
    Effect.promise(() => import("sharp"))
  );
  return toWorkspaceWebHandler(
    applicationRpcRoutes(websiteHost)(workspaceRpcOptions.path).pipe(
      provideToRoutes(
        Layer.mergeAll(DeploymentSettings, ForwardedRequestOnly, imageLibrary)
      )
    )
  );
};

const start = async () => {
  const serve = serveBackend(await loadInProcessBackend());
  // A handler builds on its first request, so one that matches no route
  // starts the backend before the first call's deadline begins.
  await serve(new Request("http://in-process.invalid/"));
  return serve;
};

let started: ReturnType<typeof start> | undefined;

/**
 * Serves the Workspace backend inside the website, through the handlers,
 * serialization and middleware the Workspace API uses. Only
 * `WorkspaceRpcConnection` may load it, where no backend origin is configured
 * outside production; production builds replace this module.
 */
export const startInProcessWorkspaceBackend = () => {
  started ??= start();
  return started;
};
