import { shareAcrossRequestsIn } from "@deskohub/workspace-domain/shared/backend/share-across-requests";
import { Effect, Exit, type Layer, Scope } from "effect";

/**
 * `layer` built at most once per process, by the first run that uses it, and
 * shared by every later run, such as a provider client and its token cache.
 * Wherever a run provides it, the run gets the process instance.
 *
 * - Share only capabilities that read nothing from a request and need no
 *   finalizer. The build's scope is never closed, since serverless processes
 *   end without a shutdown hook, and anything the build captured from the
 *   first request (headers, request context, an abort signal) would serve
 *   every later one. A capability that holds connections a long-lived
 *   process must release on shutdown uses `shareUntilShutdown`.
 * - Only a successful build is kept. A build that fails or is interrupted
 *   fails the runs waiting for it and is dropped, so the next run builds
 *   again. A runtime's own layer (`NextEffect.make`) instead keeps a failed
 *   build.
 * - The build runs in the first run's fiber, so its logs and spans belong to
 *   that run.
 * - Each shared layer memoizes the layers it is built from by itself. A run
 *   that provides one of those layers directly builds its own, and two shared
 *   layers share only what they both are built from as a shared layer.
 */
export const shareAcrossRequests = <A, E>(
  layer: Layer.Layer<A, E, never>
): Layer.Layer<A, E> => shareUntilShutdown(layer).layer;

/** A layer shared across requests, and the shutdown that releases it. */
export interface SharedUntilShutdown<A, E> {
  /** Provides the process instance, as `shareAcrossRequests` does. */
  readonly layer: Layer.Layer<A, E>;
  /**
   * Closes the build's scope, running its finalizers, such as a pool's
   * `end()`, and settles once they have. A process that shuts itself down,
   * such as a container on SIGTERM, calls it once its requests have drained.
   * It is final: a run that provides the layer afterwards dies instead of
   * building it again. Closing again, or a layer no run built, does nothing.
   */
  readonly close: () => Promise<void>;
}

/**
 * `shareAcrossRequests` for a capability with finalizers, such as a
 * connection pool: the process closes it on shutdown. On a host that never
 * shuts the process down itself, such as Vercel, `close` never runs and the
 * layer behaves exactly like `shareAcrossRequests`.
 */
export const shareUntilShutdown = <A, E>(
  layer: Layer.Layer<A, E, never>
): SharedUntilShutdown<A, E> => {
  const scope = Scope.makeUnsafe();
  return {
    layer: shareAcrossRequestsIn(scope, layer),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
