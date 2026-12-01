import { Config, Effect, Option, Record, Schema } from "effect";

/**
 * Reads and decodes the variables an environment schema names, as the
 * environment sets them. An empty value counts as unset, as it does for the
 * Workspace environment.
 */
export const readEnvSchema = <
  Fields extends Schema.Struct.Fields,
  Decoded,
  Encoded,
>(
  schema: Schema.Struct<Fields> & Schema.Codec<Decoded, Encoded>
) =>
  Effect.all(
    Record.map(schema.fields, (_, name) =>
      Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined))
    )
  ).pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(schema)));
