import { Context, Effect, Layer, Option } from "effect";

/**
 * A Layer that passes on the caller's own `service`, for a composition whose
 * signature has to output a service it leaves to its caller.
 */
export const inheritedLayer = <I, S>(service: Context.Key<I, S>) =>
  Layer.effect(service, Effect.service(service));

/**
 * Check the enclosing host on each build. Only the fallback belongs in the
 * memo map, since different hosts can supply different service instances.
 */
export const inheritedLayerOr = <I, S, E>(
  service: Context.Key<I, S>,
  fallback: Layer.Layer<I, E>
) =>
  Layer.fromBuild((memoMap, scope) =>
    Effect.flatMap(Effect.serviceOption(service), (provided) =>
      Option.isSome(provided)
        ? Effect.succeed(Context.make(service, provided.value))
        : Layer.buildWithMemoMap(fallback, memoMap, scope)
    )
  );
