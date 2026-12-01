import "server-only";
// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  CampaignSendService,
  type ICampaignSendService,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-send.service";
