import { Context, Data, Effect } from "effect";

export class RequestHeadersError extends Data.TaggedError(
  "RequestHeadersError"
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

/** A run outside any request, such as a task, a cron run, or a test. */
const noRequestHeaders: Effect.Effect<Headers, RequestHeadersError> =
  Effect.fail(
    new RequestHeadersError({
      message: "No request is being served.",
      cause: undefined,
    })
  );

/**
 * How the host reads the headers of the request being served. A host whose
 * framework keeps them in a request store, such as Next.js, provides its own
 * reader; without one, every read fails with `RequestHeadersError`.
 */
export const RequestHeaderReader = Context.Reference<
  Effect.Effect<Headers, RequestHeadersError>
>("@deskohub/workspace-backend/RequestHeaderReader", {
  defaultValue: () => noRequestHeaders,
});

/** The headers of the request being served, read through the host's reader. */
export const readRequestHeaders = Effect.flatten(RequestHeaderReader).pipe(
  Effect.withSpan("readRequestHeaders")
);
