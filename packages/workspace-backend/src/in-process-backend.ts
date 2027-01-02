/**
 * What a website that serves the backend itself loads. Its preview builds
 * bundle this module apart from the website's own, so it exports only what
 * the host needs and the host supplies the rest as services.
 */
export { applicationRpcRoutes } from "./application-rpc";
export { workspaceRpcOptions } from "./application-rpc-options";
export { workspaceAuthServices } from "./features/account/auth/container-auth";
export { AvatarImageLibrary } from "./features/account/backend/customer-avatar-normalization";
export { CampaignUnsubscribeService } from "./features/email-campaigns/backend/campaign-unsubscribe.service";
export { ordinaryWorkspaceHost } from "./shared/workspace-host";
