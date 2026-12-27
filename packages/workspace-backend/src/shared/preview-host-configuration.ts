import { Context, Option } from "effect";
import { PreviewTaskPublication } from "./backend/queue/preview-task-publication";
import {
  type Configuration,
  explicitConfiguration,
} from "./env/inherited-configuration";
import { PreviewExternalProviders } from "./preview-external-providers";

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
