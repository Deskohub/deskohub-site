import { Cache, Effect, Exit, Layer, Option } from "effect";
import {
  postHogFeatureFlagConfig,
  postHogManagementConnection,
  postHogRuntimeConfig,
} from "../../../shared/backend/config/posthog.config";
import { runStandaloneWorkspaceEffect } from "../../../shared/backend/standalone-workspace-effect";
import type { Configuration } from "../../../shared/env/inherited-configuration";
import { previewHostConfiguration } from "../../../shared/preview-host-configuration";
import {
  classifyWorkspaceFeatureFlags,
  makeWorkspaceFeatureFlagClassifier,
  makeWorkspaceFeatureFlagEvaluationMode,
  readLiveWorkspaceFeatureFlagConstantValue,
  type WorkspaceFeatureFlagClassification,
  type WorkspaceFeatureFlagClassificationCache,
  type WorkspaceFeatureFlagSettings,
} from "./feature-flag-evaluation-mode";
import {
  featureFlagSourcesOf,
  HostFeatureFlagSources,
} from "./host-feature-flag-sources";
import {
  makeWorkspaceNodeFeatureFlags,
  type WorkspaceNodeFeatureFlags,
} from "./node-feature-flags";
import {
  type RemoteEvaluationPolicy,
  remoteEvaluationPolicy,
} from "./remote-evaluation-policy";
import {
  isFlagEnabled,
  makeRequestFlagEvaluation,
  makeRunEvaluations,
} from "./request-flag-evaluation";
import { getCurrentFeatureFlagAudience } from "./subject";
import {
  unclassifiedFlag,
  type WorkspaceFeatureFlagSources,
} from "./workspace-feature-flag.service";

/** How long a set of flag sources reuses a complete classification. */
export const standaloneClassificationLifetime = "60 seconds";

/** Logs through the process's observability, so its records stay readable. */
const runClassification = runStandaloneWorkspaceEffect(
  "feature-flags.classification"
);

/** The standalone cache runs the lookup below and keeps the result for its lifetime. */
const processClassificationCache: WorkspaceFeatureFlagClassificationCache = {
  unconfigured: async (classification) => classification,
  configured: (classify) => runClassification(classify),
};

/**
 * Flag sources for a runtime without Next.js, such as the API or a Cloud Run
 * worker. Each instance remembers its own last complete classification.
 * A request shares its evaluations. Only ordinary hosts can use remote
 * definitions or evaluate a flag through the PostHog client.
 */
export const makeStandaloneFeatureFlagSources = (
  configuration?: Configuration,
  host: "ordinary" | "installed-preview" = "ordinary"
): WorkspaceFeatureFlagSources => {
  const configured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    configuration ? Effect.provide(effect, configuration) : effect;
  // Keep the installed host off both PostHog APIs, including when a
  // production stage or management settings were supplied by mistake.
  const installed = host === "installed-preview";
  const settings: Effect.Effect<WorkspaceFeatureFlagSettings> = configured(
    Effect.gen(function* () {
      const flags = yield* postHogFeatureFlagConfig;
      return {
        environment: flags.environment,
        overrides: flags.featureFlagOverrides ?? {},
        management: installed
          ? Option.none()
          : yield* postHogManagementConnection,
      };
    })
  );
  const classify = makeWorkspaceFeatureFlagClassifier();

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
                  current,
                  classify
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
    runClassification(readClassification)
  );

  let nodeFeatureFlags: WorkspaceNodeFeatureFlags | undefined;

  /** The ordinary host's remote client is built on first use. */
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
    audience: Effect.suspend(() => getCurrentFeatureFlagAudience(undefined)),
    classification: () => runClassification(readClassification),
    featureFlags: readNodeFeatureFlags,
    remoteEvaluationPolicy: installed
      ? Effect.succeed<RemoteEvaluationPolicy>("disabled")
      : configured(remoteEvaluationPolicy),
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
      const run = makeRunEvaluations();
      return {
        evaluate: (keys) => requestEvaluation.evaluateRequestFlags(run, keys),
        isEnabled: (key) =>
          requestEvaluation
            .evaluateRequestFlags(run, [key])
            .pipe(Effect.flatMap((flags) => isFlagEnabled(flags, key))),
      };
    },
  };
};

/** The process's flag sources, read from its environment. */
export const standaloneFeatureFlagSources = makeStandaloneFeatureFlagSources();

/**
 * {@link standaloneFeatureFlagSources} for ordinary runtimes. When a per-PR
 * preview host is installed, scopes a fresh, non-remote sources instance to
 * the host's inherited configuration so hosts never consult ambient settings
 * or share mutable caches or clients.
 */
export const StandaloneHostFeatureFlagSources = Layer.effect(
  HostFeatureFlagSources,
  Effect.map(Effect.context<never>(), (services) => {
    const configuration = previewHostConfiguration(services);
    const sources = configuration
      ? makeStandaloneFeatureFlagSources(configuration, "installed-preview")
      : standaloneFeatureFlagSources;
    return () => Promise.resolve(sources);
  })
);

/** Gives the flag service the standalone sources directly. */
export const StandaloneFeatureFlagSourcesLayer = featureFlagSourcesOf(
  StandaloneHostFeatureFlagSources
);
