import "server-only";
// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export { CampaignSendStatusService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-send-status.service";
