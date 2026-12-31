import "server-only";

import { cache } from "react";
import { authorizeAdministratorPage } from "@/features/administrators/server/administrator-authorization.server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { isCoworkPassesPageOpenAfterConnection } from "../backend/cowork-passes-release-gate.server";

export const isAdminPassViewsOpen = cache(async () => {
  // Never load the website's pass flag or local authorization for a preview.
  if (currentPreviewFrontendRequest() !== undefined) return false;
  await authorizeAdministratorPage();
  return isCoworkPassesPageOpenAfterConnection();
});
