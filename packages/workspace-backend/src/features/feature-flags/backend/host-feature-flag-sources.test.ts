import { expect, test } from "bun:test";
import { Context, Effect, Layer } from "effect";
import {
  featureFlagSourcesOf,
  HostFeatureFlagSources,
  HostFeatureFlagSourcesLayer,
} from "./host-feature-flag-sources";
import {
  type WorkspaceFeatureFlagSourcesLoad,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

class HostLoader extends Context.Service<
  HostLoader,
  WorkspaceFeatureFlagSourcesLoad
>()("test/HostLoader") {}
class OwnLoader extends Context.Service<
  OwnLoader,
  WorkspaceFeatureFlagSourcesLoad
>()("test/OwnLoader") {}

const unread = (name: string): WorkspaceFeatureFlagSourcesLoad =>
  Object.assign(() => Promise.reject(new Error("unused")), { source: name });

test("a module with its own flag sources and the host's handlers don't share them in one process", async () => {
  const host = unread("host");
  const own = unread("own");
  const handlers = Layer.effect(
    HostLoader,
    WorkspaceFeatureFlagSourcesLoader
  ).pipe(Layer.provide(HostFeatureFlagSourcesLayer));
  const independent = Layer.effect(
    OwnLoader,
    WorkspaceFeatureFlagSourcesLoader
  ).pipe(
    Layer.provide(
      featureFlagSourcesOf(Layer.succeed(HostFeatureFlagSources, own))
    )
  );
  for (const process of [
    Layer.mergeAll(handlers, independent),
    Layer.mergeAll(independent, handlers),
  ]) {
    const loaders = await Effect.all([HostLoader, OwnLoader]).pipe(
      Effect.provide(
        process.pipe(Layer.provide(Layer.succeed(HostFeatureFlagSources, host)))
      ),
      Effect.runPromise
    );
    expect(loaders[0]).toBe(host);
    expect(loaders[1]).toBe(own);
  }
});
