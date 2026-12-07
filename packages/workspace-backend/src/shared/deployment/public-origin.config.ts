import {
  containerPublicOrigin,
  type PublicOriginSettings,
} from "@deskohub/workspace-domain/shared/deployment/public-origin";
import { runtimeHostSchema } from "@deskohub/workspace-domain/shared/deployment/runtime-host";
import { Config, Effect, Option } from "effect";

/**
 * The origin a container's clients reach it on, read from configuration;
 * none on Vercel, where each request's own URL is public. Unreadable
 * settings are a misconfigured host and die.
 */
export const containerPublicOriginConfig = Effect.gen(function* () {
  const settings: PublicOriginSettings = {
    WORKSPACE_RUNTIME_HOST: Option.getOrUndefined(
      yield* Config.option(
        Config.schema(runtimeHostSchema, "WORKSPACE_RUNTIME_HOST")
      )
    ),
    WORKSPACE_PUBLIC_ORIGIN: Option.getOrUndefined(
      yield* Config.option(Config.String("WORKSPACE_PUBLIC_ORIGIN"))
    ),
  };
  return Option.fromNullishOr(containerPublicOrigin(settings));
}).pipe(Effect.orDie);
