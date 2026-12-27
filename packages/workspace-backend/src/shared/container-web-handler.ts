import { Context, Effect, Layer, Logger, References, Tracer } from "effect";
import { PreviewTaskPublication } from "./backend/queue/preview-task-publication";
import { inheritedConfiguration } from "./env/inherited-configuration";
import { PreviewExternalProviders } from "./preview-external-providers";
import { previewHostConfiguration } from "./preview-host-configuration";
import type { WebHandlerHost } from "./web-handler";

/**
 * A nested API owns its router and reads the forwarded request itself.
 * Share the container's configuration, logging, tracer and optional PR
 * services. Each request starts with its own caller and span context.
 */
export const containerWebHandlerHost = Effect.gen(function* () {
  const services = yield* Effect.context<never>();
  const configuration =
    previewHostConfiguration(services) ?? (yield* inheritedConfiguration);
  const layer = Layer.succeedContext(
    services.pipe(
      Context.pick(
        Logger.CurrentLoggers,
        References.MinimumLogLevel,
        Tracer.Tracer,
        PreviewTaskPublication,
        PreviewExternalProviders
      )
    )
  );
  return { configuration, layer } satisfies Pick<
    WebHandlerHost,
    "configuration" | "layer"
  >;
});
