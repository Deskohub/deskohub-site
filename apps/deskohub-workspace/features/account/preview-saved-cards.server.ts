import "server-only";

import { NextResponse } from "next/server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { markPrivateResponse } from "@/shared/utils/private-response";

/**
 * Installed PR previews run mock payments without a card vault. Any request
 * registered by `runWithPreviewFrontendRequest`—active or already closed or
 * invalidated—must fail closed here instead of reaching ordinary website
 * account, database, contract repository, or Nexi services.
 */
export const hasInstalledPreviewWithoutSavedCards = (): boolean =>
  currentPreviewFrontendRequest() !== undefined;

/**
 * Non-cacheable 503 for saved-card callbacks on installed previews when the
 * request would otherwise perform work against ordinary services.
 */
export const installedPreviewSavedCardUnavailableResponse = () =>
  markPrivateResponse(new NextResponse(null, { status: 503 }));
