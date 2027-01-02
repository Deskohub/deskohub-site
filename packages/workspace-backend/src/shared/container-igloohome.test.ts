import { expect, test } from "bun:test";
import { IgloohomeService } from "@deskohub/igloohome";
import { Effect, Layer, Result } from "effect";
import { previewTaskPublication } from "./backend/queue/preview-task-publication";
import { ContainerIgloohome, FixtureIgloohome } from "./container-igloohome";
import { previewExternalProviders } from "./preview-external-providers";
import { makePreviewHarness } from "./preview-external-providers.test-utils";
import {
  bindingFor,
  observingConfig,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "./preview-runtime.test-utils";

const pair = (runtime: Runtime, role: "api" | "tasks-worker" = "api") =>
  previewExternalProviders({
    binding: bindingFor(runtime),
    role,
    dotypos: makePreviewHarness("entry").dotypos,
  });

const resolveLock = async <A>(settings: Settings, services: Layer.Layer<A>) => {
  const { layer, observedConfigKeys } = observingConfig(settings);
  const result = await IgloohomeService.pipe(
    Effect.provide(
      ContainerIgloohome.pipe(Layer.provide(Layer.merge(services, layer)))
    ),
    Effect.result,
    Effect.runPromise
  );
  return {
    result,
    readLockConfig: [...observedConfigKeys].some((k) =>
      k.startsWith("IGLOOHOME_")
    ),
  };
};

test("a verified preview API and ordinary non-production hosts use the simulated lock", async () => {
  const simulated = await IgloohomeService.pipe(
    Effect.provide(FixtureIgloohome),
    Effect.runPromise
  );
  const own = runtimeFor(1878);
  const results = await Promise.all([
    resolveLock(runtimeSettingsFor(own), pair(own)),
    resolveLock({ WORKSPACE_DEPLOYMENT_STAGE: "sandbox" }, Layer.empty),
    resolveLock({ WORKSPACE_DEPLOYMENT_STAGE: "preview" }, Layer.empty),
  ]);
  for (const { result, readLockConfig } of results) {
    expect(Result.isSuccess(result) && result.success === simulated).toBe(true);
    expect(readLockConfig).toBe(false);
  }
});

test("a preview cannot select the production lock by changing the stage or losing its binding", async () => {
  const own = runtimeFor(1878);
  const other = runtimeFor(18780);
  const worker = runtimeFor(1878, "tasks-worker");
  const liveStage = {
    ...runtimeSettingsFor(own),
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  };
  const refused = await Promise.all([
    resolveLock(liveStage, pair(own)),
    resolveLock(liveStage, previewTaskPublication(undefined)),
    resolveLock(runtimeSettingsFor(own), previewExternalProviders(undefined)),
    resolveLock(runtimeSettingsFor(other), pair(own)),
    resolveLock(runtimeSettingsFor(worker), pair(worker, "tasks-worker")),
    resolveLock({ WORKSPACE_DEPLOYMENT_STAGE: "preview" }, pair(own)),
  ]);
  expect(refused.every((r) => !r.readLockConfig)).toBe(true);
  expect(refused.every((r) => Result.isFailure(r.result))).toBe(true);
});

test("an ordinary production host still requires configured lock credentials", async () => {
  const { result, readLockConfig } = await resolveLock(
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    Layer.empty
  );
  expect(readLockConfig).toBe(true);
  expect(Result.isFailure(result)).toBe(true);
});
