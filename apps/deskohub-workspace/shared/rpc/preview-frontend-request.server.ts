import "server-only";

import { runWithPreviewFrontendRequest } from "./preview-frontend-request-scope.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

/**
 * Runs one server-side request handler inside an unmounted request scope bound
 * to an already verified active `PreviewFrontendSession`. Accepts only a
 * genuine active session whose verified deployment origin matches
 * `request.url`, prevents switching deployments within a request, and refuses
 * fallback to ordinary transport once the scope or session closes.
 */
export const withPreviewFrontendSession = <A>(
  session: PreviewFrontendSession,
  request: Request,
  use: () => Promise<A>
): Promise<A> =>
  runWithPreviewFrontendRequest(session, request, use) ??
  Promise.reject(new PreviewBackendUnavailable({ reason: "authorization" }));
