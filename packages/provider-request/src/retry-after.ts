import { Clock, Duration, Effect, Option } from "effect";
import type { HttpClientResponse } from "effect/http";

/**
 * The wait an answer's `Retry-After` header asks for, in seconds or as an HTTP
 * date, or `undefined` without a readable one.
 */
export const readRetryAfter = (
  response: HttpClientResponse.HttpClientResponse
) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    Option.fromNullishOr(response.headers["retry-after"]).pipe(
      Option.flatMap((value) => parseRetryAfter(value.trim(), now)),
      Option.getOrUndefined
    )
  );

const parseRetryAfter = (value: string, now: number) => {
  if (/^\d+$/.test(value)) {
    return Option.some(Duration.seconds(Number(value)));
  }
  const date = Date.parse(value);
  return Number.isNaN(date)
    ? Option.none()
    : Option.some(Duration.millis(Math.max(0, date - now)));
};
