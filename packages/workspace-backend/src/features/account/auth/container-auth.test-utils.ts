import { Context, Effect, Layer, Option, Tracer } from "effect";
import type { RunAuthEffect, RunAuthEffectOrElse } from "./run-auth-effect";

export class OuterRequest extends Context.Service<OuterRequest, string>()(
  "test/ContainerAuthOuterRequest"
) {}

export class OuterIdentity extends Context.Service<OuterIdentity, string>()(
  "test/ContainerAuthOuterIdentity"
) {}

/** Mirrors ContainerAuthLive's detached Effect.runPromise runner. */
export const detachedRunEffect: RunAuthEffect = (operation) => (effect) =>
  Effect.runPromise(effect.pipe(Effect.withSpan(operation)));

export const detachedRunEffectOrElse: RunAuthEffectOrElse =
  (operation, { orElse }) =>
  (effect) =>
    Effect.runPromise(
      effect.pipe(
        Effect.catchCause((cause) => Effect.succeed(orElse(cause))),
        Effect.withSpan(operation)
      )
    );

export const recordSpans = () => {
  const recorded: Array<{
    readonly name: string;
    readonly hasParent: boolean;
  }> = [];
  const tracer = Tracer.make({
    span(options) {
      recorded.push({
        name: options.name,
        hasParent: Option.isSome(options.parent),
      });
      return new Tracer.NativeSpan(options);
    },
  });
  return { recorded, layer: Layer.succeed(Tracer.Tracer, tracer) };
};
