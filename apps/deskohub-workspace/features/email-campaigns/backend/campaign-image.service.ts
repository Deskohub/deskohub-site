import "server-only";

import { CampaignImageService } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-image.service";
import { Layer } from "effect";
import { env } from "@/env";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";

export {
  CampaignImageService,
  type CampaignImageUploadAuthorization,
  campaignImageTransformation,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-image.service";

/** Campaign body images signed here, in this deployment's stage folder. */
export const CampaignImageServiceLive = CampaignImageService.layerFor(
  env.VERCEL_ENV
).pipe(Layer.provide(WorkspaceCloudinaryLayer));
