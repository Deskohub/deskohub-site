import { Effect, Schema } from "effect";

/**
 * An array field a reply still carries but that a later backend release
 * stops sending. A missing key decodes to an empty array, so a client keeps
 * working whichever release answers it; a present value is still validated
 * and encoded unchanged.
 */
export const RetiringArray = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([]))
  );
