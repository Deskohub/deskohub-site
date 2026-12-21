import {
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Logger,
  References,
} from "effect";
import { PreviewTaskPublication } from "./backend/queue/preview-task-publication";
import { PreviewExternalProviders } from "./preview-external-providers";
import type { WebHandlerHost } from "./web-handler";

/**
 * A nested API owns its router and reads the forwarded request itself.
 * Share only the container's configuration, logging and optional PR
 * capabilities.
 */
export const containerWebHandlerHost = Effect.gen(function* () {
  const configuration = yield* ConfigProvider.ConfigProvider;
  const services = yield* Effect.context<never>();
  const layer = Layer.succeedContext(
    services.pipe(
      Context.pick(
        Logger.CurrentLoggers,
        References.MinimumLogLevel,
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
