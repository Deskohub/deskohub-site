import { Layer } from "effect";
import { ContainerWorkspaceDatabase } from "./db/container-database";
import { ContainerAuthLive } from "./features/account/auth/container-auth";
import { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
import { ReviewAccounts } from "./features/review-accounts/backend/review-accounts.repository";
import { StandaloneBackendHost } from "./standalone-backend-host";

/** The Node API's request-independent dependencies, scoped to the process. */
export const WorkspaceBackendLive = Layer.mergeAll(
  CampaignUnsubscribeService.Configured,
  ContainerAuthLive,
  ReviewAccounts.Default,
  StandaloneBackendHost
).pipe(Layer.provideMerge(ContainerWorkspaceDatabase));
