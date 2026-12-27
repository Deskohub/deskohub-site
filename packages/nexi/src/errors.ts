import { Data, type Duration, Match } from "effect";

export class ExternalAPIError extends Data.TaggedError("ExternalAPIError")<{
  readonly service: string;
  readonly operation: string;
  readonly statusCode?: number;
  readonly errorCode?: string;
  /**
   * A code outside Nexi's documented ones, or `unrecognized` when its form
   * could hold customer data.
   */
  readonly unrecognizedErrorCode?: string;
  /** The wait Nexi asked for before the next request. */
  readonly retryAfter?: Duration.Duration;
  readonly reason?: string;
  readonly message?: string;
  readonly cause?: unknown;
}> {}

export class NetworkError extends Data.TaggedError("NetworkError")<{
  readonly message: string;
  readonly url?: string;
  readonly requestNotSent?: true;
  /** No answer arrived in time; Nexi may still have acted on the request. */
  readonly timedOut?: true;
  readonly cause?: unknown;
}> {}

/**
 * Client error statuses that leave open whether Nexi acted on the request:
 * a timeout, a conflict with a concurrent request, a misdirected request, a
 * too-early replay, or rate limiting.
 */
const inconclusiveClientErrorStatuses: ReadonlySet<number> = new Set([
  408, 409, 421, 425, 429,
]);

/**
 * Whether Nexi definitively refused the request: a 4xx answer other than
 * one that leaves open whether Nexi acted on it. A network failure, a 5xx,
 * or an answer without a status says nothing about what Nexi did.
 */
export const isNexiRequestRejection = Match.type<
  ExternalAPIError | NetworkError
>().pipe(
  Match.tagsExhaustive({
    ExternalAPIError: ({ statusCode }) =>
      statusCode !== undefined &&
      statusCode >= 400 &&
      statusCode < 500 &&
      !inconclusiveClientErrorStatuses.has(statusCode),
    NetworkError: () => false,
  })
);
