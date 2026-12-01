import { Cache, ConfigProvider, Effect, Exit, Layer } from "effect";
import {
  postHogManagementConnection,
  postHogRuntimeConfig,
} from "../../../shared/backend/config/posthog.config";
import {
  classifyWorkspaceFeatureFlags,
  makeWorkspaceFeatureFlagEvaluationMode,
  readLiveWorkspaceFeatureFlagConstantValue,
  type WorkspaceFeatureFlagClassification,
  type WorkspaceFeatureFlagClassificationCache,
  type WorkspaceFeatureFlagSettings,
} from "./feature-flag-evaluation-mode";
import {
  makeWorkspaceNodeFeatureFlags,
  type WorkspaceNodeFeatureFlags,
} from "./node-feature-flags";
import { remoteEvaluationPolicy } from "./remote-evaluation-policy";
import {
  isFlagEnabled,
  makeRequestFlagEvaluation,
  makeRunEvaluations,
} from "./request-flag-evaluation";
import { getCurrentFeatureFlagAudience } from "./subject";
import {
  unclassifiedFlag,
  type WorkspaceFeatureFlagSources,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

/** How long the process reuses one classification before reading PostHog again. */
export const standaloneClassificationLifetime = "60 seconds";

/**
 * The flag settings of the process's configuration, read on each
 * classification so a runtime without PostHog configuration starts without it.
 */
const standaloneFeatureFlagSettings: Effect.Effect<WorkspaceFeatureFlagSettings> =
  Effect.all({
    config: postHogRuntimeConfig,
    management: postHogManagementConnection,
  }).pipe(
    Effect.map(({ config, management }) => ({
      environment: config.environment,
      overrides: config.featureFlagOverrides ?? {},
      management,
    }))
  );

/** The process shares one classification; the classifier keeps the last complete one. */
const processClassificationCache: WorkspaceFeatureFlagClassificationCache = {
  unconfigured: async (classification) => classification,
  configured: async (classify) => {
    const { source, values } = await Effect.runPromise(classify);
    return { classified: source !== "none", values };
  },
};

/**
 * Flag sources for a runtime without Next.js, such as the API or a Cloud Run
 * worker: the classification shared in the process for
 * {@link standaloneClassificationLifetime}, evaluations shared across the
 * request, PostHog settings read from configuration when first needed. A
 * given configuration provider replaces the process environment.
 */
export const makeStandaloneFeatureFlagSources = (
  configProvider?: ConfigProvider.ConfigProvider
): WorkspaceFeatureFlagSources => {
  const configured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    configProvider
      ? Effect.provideService(
          effect,
          ConfigProvider.ConfigProvider,
          configProvider
        )
      : effect;
  const settings = configured(standaloneFeatureFlagSettings);

  let classifications:
    | Cache.Cache<"classification", WorkspaceFeatureFlagClassification>
    | undefined;

  const readClassification = Effect.suspend(() =>
    classifications
      ? Effect.succeed(classifications)
      : Cache.makeWith(
          (_: "classification") =>
            Effect.flatMap(settings, (current) =>
              Effect.promise(() =>
                classifyWorkspaceFeatureFlags(
                  processClassificationCache,
                  current
                )
              )
            ),
          {
            capacity: 1,
            timeToLive: (exit) =>
              Exit.isSuccess(exit) ? standaloneClassificationLifetime : 0,
          }
        ).pipe(Effect.map((created) => (classifications ??= created)))
  ).pipe(Effect.flatMap((cache) => Cache.get(cache, "classification")));

  const evaluationMode = makeWorkspaceFeatureFlagEvaluationMode(() =>
    Effect.runPromise(readClassification)
  );

  let nodeFeatureFlags: WorkspaceNodeFeatureFlags | undefined;

  /** The process's remote evaluation, built from configuration on first use. */
  const readNodeFeatureFlags = Effect.suspend(() =>
    nodeFeatureFlags
      ? Effect.succeed(nodeFeatureFlags)
      : Effect.map(
          configured(postHogRuntimeConfig),
          (config) =>
            (nodeFeatureFlags ??= makeWorkspaceNodeFeatureFlags(config))
        )
  );

  const requestEvaluation = makeRequestFlagEvaluation({
    audience: Effect.suspend(() => getCurrentFeatureFlagAudience()),
    globalValue: evaluationMode.globalValue,
    featureFlags: readNodeFeatureFlags,
    remoteEvaluationPolicy: configured(remoteEvaluationPolicy),
  });

  return {
    globalValues: evaluationMode.globalValues,
    globalValue: evaluationMode.globalValue,
    constancy: evaluationMode.constancy,
    liveConstantValue: (key) =>
      Effect.flatMap(settings, (current) =>
        readLiveWorkspaceFeatureFlagConstantValue(key, current)
      ).pipe(Effect.mapError(unclassifiedFlag)),
    makeRequestFlags: () => {
      const evaluate = requestEvaluation.evaluateRequestFlags(
        makeRunEvaluations()
      );
      return {
        evaluate,
        isEnabled: (key) =>
          evaluate.pipe(Effect.flatMap((flags) => isFlagEnabled(flags, key))),
      };
    },
  };
};

/** The process's flag sources, read from its environment. */
export const standaloneFeatureFlagSources = makeStandaloneFeatureFlagSources();

/** Provides {@link standaloneFeatureFlagSources} to the flag service. */
export const StandaloneFeatureFlagSourcesLayer = Layer.succeed(
  WorkspaceFeatureFlagSourcesLoader,
  () => Promise.resolve(standaloneFeatureFlagSources)
);
