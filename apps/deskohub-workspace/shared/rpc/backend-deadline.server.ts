import "server-only";

import { type Duration, Effect } from "effect";
import type { WorkspacePreviewBinding } from "./workspace-backend-preview.server";

/**
 * Bounds a backend call on a request's critical path outside previews, where
 * `withWorkspaceRpcClient` already bounds every call with the preview
 * deadline. The call then fails with a timeout.
 */
export const withBackendDeadline =
  (preview: WorkspacePreviewBinding | undefined, deadline: Duration.Input) =>
  <A, E, R>(call: Effect.Effect<A, E, R>) =>
    preview ? call : call.pipe(Effect.timeout(deadline));
