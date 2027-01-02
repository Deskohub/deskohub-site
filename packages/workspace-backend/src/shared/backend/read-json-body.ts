import { isParsedJson } from "@deskohub/workspace-domain/shared/utils/parsed-json";
import { Effect, Option, Schema } from "effect";

const parseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

/**
 * The JSON a provider webhook or a queue delivery carries, or none when the
 * body is not JSON and so can never succeed. A body that fails to arrive
 * fails instead, so the sender may deliver it again.
 *
 * It accepts whatever `JSON.parse` does, including a number too large to be
 * finite such as `1e400`. The caller's decoder refuses what it can't use and
 * ignores fields it doesn't read.
 */
export const readJsonBody = (request: Request) =>
  Effect.tryPromise(() => request.text()).pipe(
    Effect.map((body) => Option.filter(parseJson(body), isParsedJson))
  );
