import "server-only";

import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

/**
 * Answers `fallback` when the backend is older than the website and doesn't
 * have the method, as after a rollback. Use it only for what a page can do
 * without; every other failure stays.
 */
export const orWhenUnsupported =
  <B>(fallback: B) =>
  <A, E, R>(remote: Effect.Effect<A, E, R>) =>
    remote.pipe(
      Effect.catchIf(
        (error) =>
          (error instanceof BackendUnavailable ||
            error instanceof PreviewBackendUnavailable) &&
          error.reason === "unsupported",
        () =>
          Effect.logWarning(
            "The Workspace backend doesn't have this method yet"
          ).pipe(Effect.as(fallback))
      )
    );
