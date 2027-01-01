import "server-only";

import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Predicate } from "effect";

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
          // A verified session can belong to the separate server startup
          // bundle. Its errors have a different constructor from this route's.
          (error instanceof BackendUnavailable ||
            (error instanceof Error &&
              Predicate.isTagged(error, "PreviewBackendUnavailable") &&
              Predicate.hasProperty(error, "reason"))) &&
          error.reason === "unsupported",
        () =>
          Effect.logWarning(
            "The Workspace backend doesn't have this method yet"
          ).pipe(Effect.as(fallback))
      )
    );
