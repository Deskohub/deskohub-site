import "server-only";

import { CampaignImageService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-image.service";
import { Layer } from "effect";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";

export {
  CampaignImageService,
  type CampaignImageUploadAuthorization,
  campaignImageTransformation,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-image.service";

/**
 * Campaign body images signed here, in the folder of the deployment stage that
 * every host configures the same way.
 */
export const CampaignImageServiceLive = CampaignImageService.FromConfig.pipe(
  Layer.provide(WorkspaceCloudinaryLayer)
);
