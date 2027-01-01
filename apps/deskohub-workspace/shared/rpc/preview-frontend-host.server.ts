import "server-only";

import { shareAcrossRequestsIn } from "@deskohub/workspace-domain/shared/backend/share-across-requests";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { preparePreviewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import { matchesPreviewFrontendRequest } from "./preview-frontend-request-scope.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";
import { failPreviewBackend } from "./workspace-backend-preview.server";

interface PreviewFrontendHost {
  /**
   * Runs `use` as one request of this deployment, starting the session if no
   * earlier request did. Settles exactly as `use` does. Rejects with
   * `PreviewBackendUnavailable`, without calling `use`, when the session can't
   * start, is closed or doesn't serve `request`.
   */
  readonly run: <A>(request: Request, use: () => Promise<A>) => Promise<A>;
  /**
   * Ends the session for good, even if no request started it. Call it once
   * requests have drained: a request still open loses its backend.
   */
  readonly close: () => Promise<void>;
}

class PreviewFrontendInstallation extends Context.Service<
  PreviewFrontendInstallation,
  PreviewFrontendSession
>()("PreviewFrontendInstallation") {}

/**
 * Serves one preview deployment's requests through one verified session.
 *
 * Copies `input` and `dependencies` now, but contacts no provider until the
 * first request. Requests that arrive during startup wait for it and share its
 * outcome. A failed startup isn't kept, so the next request starts again.
 */
export const createPreviewFrontendHost = (
  input: Parameters<typeof preparePreviewFrontendBootstrap>[0],
  dependencies: Parameters<typeof preparePreviewFrontendBootstrap>[1]
): PreviewFrontendHost => {
  const { publicOrigin, start } = preparePreviewFrontendBootstrap(
    input,
    dependencies
  );
  const scope = Scope.makeUnsafe();
  const installation = shareAcrossRequestsIn(
    scope,
    Layer.effect(PreviewFrontendInstallation, start)
  );
  const session = PreviewFrontendInstallation.pipe(
    Effect.provide(installation),
    // A closed installation dies. Every cause is a refusal here, and none of
    // its details may reach the request or the log.
    Effect.catchCause(() => failPreviewBackend({ reason: "authorization" }))
  );
  return Object.freeze({
    run: async <A>(request: Request, use: () => Promise<A>) =>
      // Only startup is mapped to a refusal. `use` runs outside the Effect, so
      // its redirects and errors keep their identity.
      withPreviewFrontendSession(
        await runWorkspaceEffect("previewFrontend.startup")(
          matchesPreviewFrontendRequest(request, publicOrigin)
            ? session
            : failPreviewBackend({ reason: "authorization" })
        ),
        request,
        use
      ),
    close: () =>
      runWorkspaceEffect("previewFrontend.shutdown")(
        Scope.close(scope, Exit.void)
      ),
  });
};
