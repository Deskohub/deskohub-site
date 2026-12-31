import { Effect, Layer } from "effect";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../../shared/backend/queue/preview-task-publication";
import { containerWebHandlerHost } from "../../../shared/container-web-handler";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../../shared/preview-runtime.test-utils";

export const makePreviewHosts = async () => {
  const runtime = runtimeFor(1878, "api");
  const binding = bindingFor(runtime);
  const settings = configured(runtimeSettingsFor(runtime));
  const validProviders = previewExternalProviders({
    binding,
    role: "api",
  });
  const validPublication = previewTaskPublication({
    binding,
    role: "api",
    access: {
      get: Effect.die("Unexpected preview token lookup"),
      invalidate: () => Effect.die("Unexpected preview token invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("transport must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    ),
  });
  const containerHost = await Effect.runPromise(
    containerWebHandlerHost.pipe(
      Effect.provide(Layer.mergeAll(validProviders, validPublication, settings))
    )
  );
  const ordinaryContainerHost = await Effect.runPromise(
    containerWebHandlerHost.pipe(
      Effect.provide(configured({ WORKSPACE_DEPLOYMENT_STAGE: "preview" }))
    )
  );

  const forgedUndefinedProviders: Layer.Layer<PreviewExternalProviders> =
    Reflect.apply(Layer.succeed, undefined, [
      PreviewExternalProviders,
      undefined,
    ]);
  const forgedUndefinedPublication: Layer.Layer<PreviewTaskPublication> =
    Reflect.apply(Layer.succeed, undefined, [
      PreviewTaskPublication,
      undefined,
    ]);
  const forgedObjectProviders: Layer.Layer<PreviewExternalProviders> =
    Reflect.apply(Layer.succeed, undefined, [PreviewExternalProviders, {}]);
  const forgedObjectPublication: Layer.Layer<PreviewTaskPublication> =
    Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, {}]);

  const providers = Layer.merge(validProviders, settings);
  const publisher = Layer.merge(validPublication, settings);
  const container = Layer.merge(
    containerHost.layer,
    containerHost.configuration
  );
  const ordinaryPreviewStageHost = Layer.merge(
    ordinaryContainerHost.layer,
    ordinaryContainerHost.configuration
  );
  const missingProviders = previewExternalProviders(undefined);
  const missingPublisher = previewTaskPublication(undefined);
  const installedHosts = [
    providers,
    publisher,
    container,
    missingProviders,
    missingPublisher,
    forgedUndefinedProviders,
    forgedUndefinedPublication,
    forgedObjectProviders,
    forgedObjectPublication,
  ] as const;
  const ordinary = { installed: false, layer: Layer.empty } as const;
  const schedule = [
    ordinary,
    { installed: true, layer: container },
    { installed: false, layer: ordinaryPreviewStageHost },
    { installed: true, layer: providers },
    ordinary,
    { installed: true, layer: publisher },
    { installed: true, layer: missingProviders },
    { installed: true, layer: missingPublisher },
    ordinary,
  ] as const;
  return { installedHosts, container, ordinaryPreviewStageHost, schedule };
};
