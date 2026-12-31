import "server-only";

import { Effect, Layer } from "effect";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";
import { authorizeAdministratorPage } from "@/features/administrators/server/administrator-authorization.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { isCoworkPassesPageOpenAfterConnection } from "../backend/cowork-passes-release-gate.server";
import { readAdministrationPassAvailability } from "./pass-reads-transport.server";

/**
 * Whether the API paired with an installed preview has passes open, asked as
 * the caller. Sign-in and the 404 of a caller without a grant pass through;
 * an API that can't answer closes the pages, as an undecided flag does.
 */
const isOpenOnPairedApi = async () => {
  try {
    return await runAdministrationPage(
      "administration.pass-views",
      Effect.succeed(false),
      Layer.empty,
      {
        locale: await getRequestLocale(),
        query: readAdministrationPassAvailability,
      }
    );
  } catch (failure) {
    unstable_rethrow(failure);
    return false;
  }
};

export const isAdminPassViewsOpen = cache(async () => {
  // Never load the website's pass flag or local authorization for a preview.
  const preview = currentPreviewFrontendRequest();
  if (preview !== undefined) return preview.isActive() && isOpenOnPairedApi();
  await authorizeAdministratorPage();
  return isCoworkPassesPageOpenAfterConnection();
});
