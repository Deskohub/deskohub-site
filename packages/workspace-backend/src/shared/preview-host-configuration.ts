import { Context, Effect, Option } from "effect";
import { PreviewTaskPublication } from "./backend/queue/preview-task-publication";
import {
  type Configuration,
  explicitConfiguration,
  inheritedConfiguration,
} from "./env/inherited-configuration";
import {
  onPreviewCustomerApi,
  PreviewExternalProviders,
} from "./preview-external-providers";

/**
 * Either preview service marks an installed host, even if its binding is
 * unusable. Only an ordinary host may fall back to the process environment.
 */
export const previewHostConfiguration = (
  services: Context.Context<never>
): Configuration | undefined => {
  if (
    Option.isNone(Context.getOption(services, PreviewExternalProviders)) &&
    Option.isNone(Context.getOption(services, PreviewTaskPublication))
  )
    return undefined;

  return explicitConfiguration(services);
};

/**
 * Run a customer read on a host allowed to answer it. An ordinary host, such
 * as production, reads with its own settings. Either preview marker requires
 * a verified preview API, so a partial or stale installation is refused and
 * never treated as ordinary.
 */
export const onCustomerApiHost = Effect.fnUntraced(function* <A, E, R>(
  read: Effect.Effect<A, E, R>
) {
  const services = yield* Effect.context<never>();
  return yield* previewHostConfiguration(services) === undefined
    ? read
    : onPreviewCustomerApi(read);
});

/**
 * Carry the host's provider choices into work that connects later. An
 * incomplete preview keeps its markers and never inherits process settings.
 */
export const inheritedProviderHost = Effect.gen(function* () {
  const services = yield* Effect.context<never>();
  const configuration =
    previewHostConfiguration(services) ?? (yield* inheritedConfiguration);
  const providers = Context.pick(
    PreviewExternalProviders,
    PreviewTaskPublication
  )(services);
  return { configuration, providers };
});
