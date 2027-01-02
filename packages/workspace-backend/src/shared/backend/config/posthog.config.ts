import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import type { PostHogFeatureFlagDefinitions } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Config, Effect, Option, Schema } from "effect";
import {
  postHogFeatureFlagOverrideEnvironmentSchema,
  resolveFeatureFlagOverrides,
} from "../../../features/feature-flags/backend/feature-flag-overrides";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";

export interface PostHogRuntimeConfig {
  readonly environment: string;
  readonly featureFlagOverrides?: PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>;
  readonly ingestHost: string;
  readonly projectToken?: string;
  readonly serviceName: string;
  readonly serviceNamespace: string;
}

/** The PostHog project's management API, which serves flag definitions. */
export interface PostHogManagementConnection {
  readonly apiKey: string;
  readonly host: URL;
  readonly projectId: PostHogProjectId;
}

const defaultIngestHost = "https://eu.i.posthog.com";

/** A variable's trimmed value; none when unset or blank. */
export const optionalPostHogSetting = (setting: Config.Config<string>) =>
  Config.option(setting).pipe(
    Config.map((value) =>
      value.pipe(
        Option.map((setting) => setting.trim()),
        Option.filter((setting) => setting !== "")
      )
    )
  );

const optionalSetting = (name: string) =>
  optionalPostHogSetting(Config.String(name));

const settingOr = (name: string, fallback: string) =>
  optionalSetting(name).pipe(Config.map(Option.getOrElse(() => fallback)));

/**
 * The deployment's stage; development when the host names none, so a
 * runtime without stage configuration never fails to read PostHog settings.
 */
const postHogEnvironment = deploymentStageConfig.pipe(
  Effect.orElseSucceed(() => "development" as const)
);

/**
 * `POSTHOG_FEATURE_FLAG_OVERRIDES` narrowed to the generated contract. An
 * invalid value, or any value in production, is ignored with a warning
 * instead of failing the caller.
 */
const configuredFeatureFlagOverrides = Effect.gen(function* () {
  const configured = yield* optionalSetting("POSTHOG_FEATURE_FLAG_OVERRIDES");
  if (Option.isNone(configured)) return undefined;
  const environment = yield* postHogEnvironment;
  return yield* Schema.decodeEffect(
    postHogFeatureFlagOverrideEnvironmentSchema
  )({
    POSTHOG_FEATURE_FLAG_OVERRIDES: configured.value,
    VERCEL_ENV: environment,
  }).pipe(
    Effect.map(({ POSTHOG_FEATURE_FLAG_OVERRIDES }) =>
      resolveFeatureFlagOverrides(POSTHOG_FEATURE_FLAG_OVERRIDES)
    ),
    Effect.catch((issue) =>
      Effect.logWarning("Ignoring invalid PostHog feature flag overrides", {
        issue: issue.message,
      }).pipe(Effect.as(undefined))
    )
  );
});

/** Local flag decisions require only the deployment stage and its overrides. */
export const postHogFeatureFlagConfig = Effect.gen(function* () {
  const featureFlagOverrides = yield* configuredFeatureFlagOverrides;
  return {
    environment: yield* postHogEnvironment,
    ...(featureFlagOverrides && { featureFlagOverrides }),
  };
}).pipe(Effect.orDie);

/**
 * The deployment's PostHog settings, read when asked so a runtime without
 * PostHog configuration starts and runs without it: no project token means
 * no server events, no overrides means none.
 */
export const postHogRuntimeConfig: Effect.Effect<PostHogRuntimeConfig> =
  Effect.gen(function* () {
    const projectToken = yield* optionalSetting(
      "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN"
    );
    const flags = yield* postHogFeatureFlagConfig;
    return {
      ...flags,
      ingestHost: yield* settingOr("POSTHOG_INGEST_HOST", defaultIngestHost),
      serviceName: yield* settingOr(
        "POSTHOG_SERVICE_NAME",
        "deskohub-workspace"
      ),
      serviceNamespace: yield* settingOr(
        "POSTHOG_SERVICE_NAMESPACE",
        "deskohub"
      ),
      ...(Option.isSome(projectToken) && { projectToken: projectToken.value }),
    };
  }).pipe(Effect.orDie);

/**
 * The management API connection: `POSTHOG_API_KEY`, `POSTHOG_API_HOST` and
 * `POSTHOG_PROJECT_ID`. None unless all three are set.
 */
export const postHogManagementConnection: Effect.Effect<
  Option.Option<PostHogManagementConnection>
> = Effect.gen(function* () {
  const apiKey = yield* optionalSetting("POSTHOG_API_KEY");
  const host = yield* optionalSetting("POSTHOG_API_HOST");
  const projectId = yield* optionalSetting("POSTHOG_PROJECT_ID");
  if (Option.isNone(apiKey) || Option.isNone(host) || Option.isNone(projectId))
    return Option.none();
  return Option.some({
    apiKey: apiKey.value,
    host: new URL(host.value),
    projectId: PostHogProjectId.make(projectId.value),
  });
}).pipe(Effect.orDie);
