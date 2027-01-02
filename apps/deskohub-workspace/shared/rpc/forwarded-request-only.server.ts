import "server-only";

import {
  RequestHeaderReader,
  RequestHeadersError,
} from "@deskohub/workspace-backend/shared/request-headers";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

/**
 * Provides `services` to routes both while they build and while they serve a
 * request. A route reads its host's services at either point.
 */
export const provideToRoutes =
  <E2, R2>(services: Layer.Layer<never, E2, R2>) =>
  <A, E, R>(routes: Layer.Layer<A, E, R>) =>
    routes.pipe(HttpRouter.provideRequest(services), Layer.provide(services));

/**
 * Next still holds the visitor's whole request while a backend this process
 * serves handles a call. Its handlers see only what their caller forwarded,
 * as they do over HTTP.
 */
export const ForwardedRequestOnly = Layer.succeed(
  RequestHeaderReader,
  Effect.fail(
    new RequestHeadersError({
      message: "The backend reads only the headers its caller forwarded.",
      cause: undefined,
    })
  )
);
