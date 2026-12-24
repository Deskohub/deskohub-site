import { Effect, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";

/** PostHog error codes are lowercase words joined by underscores. */
const postHogCodePattern = /^[a-z][a-z0-9_]{0,63}$/;

const ErrorAnswerSchema = Schema.Struct({ code: Schema.String });

/**
 * The machine code of a PostHog error answer, never its `detail` text: a code
 * outside PostHog's vocabulary becomes `unrecognized`, and an answer without a
 * readable code becomes `http_<status>`.
 */
export const postHogFailureCode = (
  response: HttpClientResponse.HttpClientResponse
) =>
  response.text.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorAnswerSchema))
    ),
    Effect.map(({ code }) =>
      postHogCodePattern.test(code) ? code : "unrecognized"
    ),
    Effect.orElseSucceed(() => `http_${response.status}`)
  );
