import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { optionalPostHogSetting } from "../../shared/backend/config/posthog.config";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import {
  type PostHogHistoryConfig,
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

const defaultServiceName = "deskohub-workspace";

const disabledPostHogHistoryConfig: PostHogHistoryConfig = {
  environment: "preview",
  serviceName: defaultServiceName,
};

const optionalSetting = (name: string) =>
  optionalPostHogSetting(Config.String(name)).pipe(
    Config.map(Option.getOrUndefined)
  );

/**
 * PostHog history settings, each optional: without them history reads as
 * unavailable. An installed Workspace preview never reads PostHog settings or
 * credentials.
 */
export const postHogHistoryConfig: Layer.Layer<
  PostHogHistoryRuntimeConfig,
  Config.ConfigError
> = Layer.effect(
  PostHogHistoryRuntimeConfig,
  Effect.gen(function* () {
    if (
      previewHostConfiguration(yield* Effect.context<never>()) !== undefined
    ) {
      return disabledPostHogHistoryConfig;
    }
    const { apiKey, host, projectId, stage, vercelEnvironment, serviceName } =
      yield* Config.all({
        apiKey: optionalSetting("POSTHOG_API_KEY"),
        host: optionalSetting("POSTHOG_API_HOST"),
        projectId: optionalSetting("POSTHOG_PROJECT_ID").pipe(
          Config.map((value) =>
            value !== undefined ? PostHogProjectId.make(value) : undefined
          )
        ),
        // The stage the container serves, else Vercel's, as telemetry names it.
        stage: optionalSetting("WORKSPACE_DEPLOYMENT_STAGE"),
        vercelEnvironment: optionalSetting("VERCEL_ENV"),
        serviceName: optionalSetting("POSTHOG_SERVICE_NAME"),
      });
    const hasConnection =
      apiKey !== undefined && host !== undefined && projectId !== undefined;
    return {
      environment: stage ?? vercelEnvironment ?? "development",
      serviceName: serviceName ?? defaultServiceName,
      ...(hasConnection && { apiKey, host, projectId }),
    };
  })
);

/**
 * Reservation history wired to the deployment's PostHog settings. Installed
 * Workspace previews stay unavailable without reading PostHog credentials or
 * building an outbound client.
 */
export const postHogReservationHistory: Layer.Layer<
  PostHogReservationHistory,
  Config.ConfigError
> = Layer.unwrap(
  Effect.map(Effect.context<never>(), (services) =>
    previewHostConfiguration(services) !== undefined
      ? PostHogReservationHistory.Unavailable
      : PostHogReservationHistory.Default.pipe(
          Layer.provide(
            Layer.merge(postHogHistoryConfig, FetchHttpClient.layer)
          )
        )
  )
);
