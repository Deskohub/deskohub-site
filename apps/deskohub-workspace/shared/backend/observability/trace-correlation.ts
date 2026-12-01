import * as OtelTracer from "@effect/opentelemetry/OtelTracer";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import type { Effect } from "effect";

/**
 * Parents `effect` on the OpenTelemetry span active where this is called,
 * such as the span of the request being served. The effect stays in that
 * trace wherever a runtime runs it, even one without tracing.
 */
export const continueActiveTrace = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext)
    ? OtelTracer.withSpanContext(effect, spanContext)
    : effect;
};
