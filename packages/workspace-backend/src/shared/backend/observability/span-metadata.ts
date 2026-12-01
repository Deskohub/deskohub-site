import { Effect, Option } from "effect";

/**
 * The ids of the current span, or of the outside span the effect continues,
 * which tie an event or a log to its trace; empty outside a span.
 */
export const collectSpanMetadata = Effect.gen(function* () {
  const currentSpan = yield* Effect.currentParentSpan.pipe(Effect.option);
  return currentSpan.pipe(
    Option.map((span) => ({
      "effect.span_id": span.spanId,
      "effect.trace_id": span.traceId,
    })),
    Option.getOrElse(() => ({}))
  );
});
