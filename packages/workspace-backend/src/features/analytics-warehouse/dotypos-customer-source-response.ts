import type {
  DotyposCustomerSourceError,
  DotyposCustomerSourcePage,
  DotyposCustomerSourceRequest,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import { Effect, Match, Redacted } from "effect";

/**
 * Forwards PostHog's `Authorization` header and its `since` and `cursor`
 * query values unread; the backend checks and validates them.
 */
export const readDotyposCustomerSourceRequest = (
  request: Request
): typeof DotyposCustomerSourceRequest.Type => {
  const { since, cursor } = Object.fromEntries(
    new URL(request.url).searchParams
  );
  const authorization = request.headers.get("authorization");
  return {
    ...(authorization !== null && {
      authorization: Redacted.make(authorization),
    }),
    ...(since !== undefined && { since }),
    ...(cursor !== undefined && { cursor }),
  };
};

/**
 * The source could not be reached: its services, the host's transport
 * setting, or the backend behind it failed.
 */
interface SourceUnreachable {
  readonly _tag:
    | "DotyposCustomerSourceUnavailable"
    | "BackendUnavailable"
    | "PreviewBackendUnavailable"
    | "ConfigError";
}

/** Every failure a source read can end in, as the edge answers it. */
export type DotyposCustomerSourceReadFailure =
  | DotyposCustomerSourceError
  | SourceUnreachable;

const unavailableMessage = "Dotypos customers are unavailable.";

/** Keeps every answer out of shared caches and its URL off other origins. */
const privateHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};

const errorResponse = (
  status: number,
  message: string,
  headers: Record<string, string> = {}
) =>
  Response.json(
    { error: message },
    { status, headers: { ...headers, ...privateHeaders } }
  );

/**
 * PostHog's HTTP contract for the source: the page as JSON, or each failure
 * as its status, `Retry-After` and `WWW-Authenticate` headers. Every answer
 * stays out of shared caches. PostHog retries 429 and 5xx answers.
 */
export const toDotyposCustomerSourceResponse = <R>(
  read: Effect.Effect<
    typeof DotyposCustomerSourcePage.Encoded,
    DotyposCustomerSourceReadFailure,
    R
  >
): Effect.Effect<Response, never, R> =>
  read.pipe(
    Effect.map((page) => Response.json(page, { headers: privateHeaders })),
    Effect.catch((error) =>
      Effect.succeed(
        Match.value(error).pipe(
          Match.tagsExhaustive({
            DotyposCustomerSourceDisabled: () =>
              errorResponse(404, "Not found."),
            DotyposCustomerSourceUnauthorized: () =>
              errorResponse(401, "Unauthorized.", {
                "WWW-Authenticate": "Bearer",
              }),
            InvalidDotyposCustomerSourceQuery: () =>
              errorResponse(400, "Invalid since or cursor."),
            DotyposCustomerExportBudgetSpent: ({ retryAfterSeconds }) =>
              errorResponse(429, "The export budget is spent; retry later.", {
                "Retry-After": `${retryAfterSeconds}`,
              }),
            DotyposCustomerExportBudgetUnavailable: () =>
              errorResponse(503, "The export budget is unavailable."),
            DotyposCustomersRateLimited: ({ retryAfterSeconds }) =>
              errorResponse(429, "Dotypos is rate limiting requests.", {
                "Retry-After": `${retryAfterSeconds}`,
              }),
            DotyposCustomersUnavailable: () =>
              errorResponse(502, unavailableMessage),
            DotyposCustomerSourceUnavailable: sourceUnavailable,
            BackendUnavailable: sourceUnavailable,
            PreviewBackendUnavailable: sourceUnavailable,
            ConfigError: sourceUnavailable,
          })
        )
      )
    )
  );

const sourceUnavailable = () =>
  errorResponse(503, "The Dotypos customer source is unavailable.");
