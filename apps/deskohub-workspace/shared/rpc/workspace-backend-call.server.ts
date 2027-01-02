import "server-only";

import type { AnonymousCaller } from "@deskohub/workspace-rpc";
import { type Duration, Effect } from "effect";
import { withBackendDeadline } from "./backend-deadline.server";
import {
  failPreviewBackend,
  previewTransport,
  workspacePreviewBinding,
} from "./workspace-backend-preview.server";
import {
  type WorkspaceRpcClient,
  withWorkspaceRpcClient,
} from "./workspace-rpc-client.server";

const requestPreview = Effect.gen(function* () {
  const transport = yield* previewTransport;
  if (transport === undefined) return undefined;
  return transport === "preview-rpc"
    ? yield* workspacePreviewBinding
    : yield* failPreviewBackend({ reason: "configuration" });
});

/**
 * Asks the Workspace backend for this request within `deadline`, uncached.
 * Callers never choose how the backend is reached: an installed or manually
 * bound preview asks its own API, and every other deployment asks the one
 * `WorkspaceRpcConnection` finds. Starting a backend inside this process, on
 * its first call, doesn't count against the deadline.
 */
export const callWorkspaceBackend = <A, E>(
  caller: AnonymousCaller,
  deadline: Duration.Input,
  call: (client: WorkspaceRpcClient) => Effect.Effect<A, E>
) =>
  Effect.flatMap(requestPreview, (preview) =>
    withWorkspaceRpcClient(
      caller,
      preview,
      (client) => call(client).pipe(withBackendDeadline(preview, deadline)),
      "protected-reservation",
      deadline
    )
  );
