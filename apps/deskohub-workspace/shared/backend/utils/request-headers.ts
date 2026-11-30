import "server-only";

import {
  RequestHeaderReader,
  RequestHeadersError,
} from "@deskohub/workspace-backend/shared/request-headers";
import { Effect, Layer } from "effect";
import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";

export { RequestHeadersError } from "@deskohub/workspace-backend/shared/request-headers";

/**
 * Next's request headers. Next.js control flow, such as a prerender bailout,
 * propagates unchanged.
 */
export const getRequestHeaders = Effect.tryPromise({
  try: () => headers(),
  catch: (cause) => {
    unstable_rethrow(cause);
    return new RequestHeadersError({
      message: "Could not load the current request headers.",
      cause,
    });
  },
}).pipe(Effect.withSpan("getRequestHeaders"));

/** Lets backend code read Next's request headers through `RequestHeaderReader`. */
export const NextRequestHeaderReaderLive = Layer.succeed(
  RequestHeaderReader,
  getRequestHeaders
);
