import "server-only";

import { makeWorkspaceCloudinaryLayer } from "@deskohub/workspace-backend/shared/cloudinary";
import { env } from "@/env";

export const WorkspaceCloudinaryLayer = makeWorkspaceCloudinaryLayer({
  cloudName: env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  apiKey: env.CLOUDINARY_API_KEY,
  apiSecret: env.CLOUDINARY_API_SECRET,
});
