import { Effect } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";

/** Provides a request's own context to the work that serves it. */
type ProvideRequestContext = (
  headers: Headers
) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Serves each request an Effect router routes in that request's own context,
 * which `provideRequestContext` builds from the request's headers. A web
 * handler serves outside any framework request scope, so without this Layer
 * a host's request-header reader there finds no request. An HTTP adapter
 * merges it into the API Layer it hands its web handler, beside its routes.
 * A request no route matches skips global middleware and runs no handler.
 */
export const routerRequestContext = (
  provideRequestContext: ProvideRequestContext
) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        effect.pipe(provideRequestContext(new Headers(request.headers)))
      ),
    { global: true }
  );
