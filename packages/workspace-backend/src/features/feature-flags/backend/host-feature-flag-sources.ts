import { Context, Effect, Layer } from "effect";
import {
  type WorkspaceFeatureFlagSourcesLoad,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

/**
 * The flag sources of the process that serves the backend. Handlers require
 * them instead of choosing their own, so a host that forgets to provide them
 * doesn't compile.
 */
export class HostFeatureFlagSources extends Context.Service<
  HostFeatureFlagSources,
  WorkspaceFeatureFlagSourcesLoad
>()("@deskohub-workspace/feature-flags/HostFeatureFlagSources") {}

const loaderOfHostSources = () =>
  Layer.effect(
    WorkspaceFeatureFlagSourcesLoader,
    Effect.service(HostFeatureFlagSources)
  );

/** Gives the flag service the host's sources. */
export const HostFeatureFlagSourcesLayer = loaderOfHostSources();

/**
 * Gives the flag service the sources of `host` instead of the surrounding
 * host's. A process builds each layer value once, whatever it is provided
 * with, so these sources need a layer of their own.
 */
export const featureFlagSourcesOf = <E, R>(
  host: Layer.Layer<HostFeatureFlagSources, E, R>
) => loaderOfHostSources().pipe(Layer.provide(host));

/**
 * Binds only the host's flag sources into a service that decides its release
 * gates after it is built, so each decision keeps the request it runs in.
 */
export const withHostFeatureFlagSources = <A, E, R>(
  make: (flagSources: Layer.Layer<never>) => Layer.Layer<A, E, R>
) =>
  Layer.unwrap(
    Effect.map(HostFeatureFlagSources, (load) =>
      make(Layer.succeed(WorkspaceFeatureFlagSourcesLoader, load))
    )
  );
