import "server-only";
// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  CampaignOperations,
  type ICampaignOperations,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-operations.service";
