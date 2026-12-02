import { type Context, Effect, Layer } from "effect";

/**
 * A Layer that passes on the caller's own `service`, for a composition whose
 * signature has to output a service it leaves to its caller.
 */
export const inheritedLayer = <I, S>(service: Context.Key<I, S>) =>
  Layer.effect(service, Effect.service(service));
