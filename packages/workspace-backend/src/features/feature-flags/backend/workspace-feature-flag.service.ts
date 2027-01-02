import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import {
  PostHogFeatureFlagEvaluationError,
  type PostHogFeatureFlagEvaluationOptions,
  type TypedPostHogFeatureFlagEvaluationSnapshot,
} from "@deskohub/analytics-posthog/feature-flags/node";
import type {
  PostHogFeatureFlagDefinitions,
  PostHogFeatureFlagKey,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Context, Effect, Layer, Match, Option } from "effect";

/** The flags whose value is the same for every request. */
type ConstantFeatureFlagValues =
  PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>;

type WorkspaceFeatureFlagSnapshot = Pick<
  TypedPostHogFeatureFlagEvaluationSnapshot<PostHogFeatureFlagDefinitions>,
  "getFlag"
>;

export interface IWorkspaceFeatureFlagService {
  readonly evaluateFlags: (
    options?: PostHogFeatureFlagEvaluationOptions<PostHogFeatureFlagDefinitions>
  ) => Effect.Effect<
    WorkspaceFeatureFlagSnapshot,
    PostHogFeatureFlagEvaluationError
  >;
  /**
   * The flag's value: a constant, else the request's evaluation, which also
   * stands in for a classification that couldn't be read.
   */
  readonly isEnabled: <Key extends PostHogFeatureFlagKey>(
    key: Key
  ) => Effect.Effect<boolean, PostHogFeatureFlagEvaluationError>;
  /**
   * The flag's value for output that can be stored: a constant, else the
   * request's evaluation of a flag decided per visitor. Fails without
   * reading the request when no classification could be read, since a
   * prerender can't read the request.
   */
  readonly decision: <Key extends PostHogFeatureFlagKey>(
    key: Key
  ) => Effect.Effect<boolean, PostHogFeatureFlagEvaluationError>;
  /**
   * The flag's value when it is the same for every visitor, read without the
   * request; none when the flag is decided per visitor. Fails when no
   * classification could be read. An unattended side effect can require a
   * live definition to avoid authorizing a write using a stale snapshot.
   */
  readonly constantValue: <Key extends PostHogFeatureFlagKey>(
    key: Key,
    options?: { readonly requireLiveDefinition: true }
  ) => Effect.Effect<Option.Option<boolean>, PostHogFeatureFlagEvaluationError>;
}

/**
 * How a flag is decided: one value for every request, per request, or not at
 * all, because no classification could be read, so a flag that isn't
 * overridden can't be told apart from a constant one.
 */
export type WorkspaceFeatureFlagConstancy =
  | { readonly kind: "constant"; readonly value: boolean }
  | { readonly kind: "per-request" }
  | { readonly kind: "unclassified" };

/** One build's evaluation of the request's (or run's) flags. */
interface WorkspaceRequestFlags {
  readonly evaluate: (
    keys?: readonly PostHogFeatureFlagKey[]
  ) => Effect.Effect<
    WorkspaceFeatureFlagSnapshot,
    PostHogFeatureFlagEvaluationError
  >;
  /** Only `true` is enabled; a flag PostHog omitted fails. */
  readonly isEnabled: (
    key: PostHogFeatureFlagKey
  ) => Effect.Effect<boolean, PostHogFeatureFlagEvaluationError>;
}

/**
 * Where the service reads flag classifications and evaluations. The runtime
 * owns how classifications are cached: on Vercel a Next.js `"use cache"`
 * function, elsewhere whatever the runtime provides.
 */
export interface WorkspaceFeatureFlagSources {
  /** The requested values only when every requested flag is constant. */
  readonly globalValues: (
    keys: readonly PostHogFeatureFlagKey[]
  ) => Promise<ConstantFeatureFlagValues | undefined>;
  readonly globalValue: (
    key: PostHogFeatureFlagKey
  ) => Promise<boolean | undefined>;
  readonly constancy: (
    key: PostHogFeatureFlagKey
  ) => Promise<WorkspaceFeatureFlagConstancy>;
  /** A live constant for an unattended side effect, without snapshot fallback. */
  readonly liveConstantValue: (
    key: PostHogFeatureFlagKey
  ) => Effect.Effect<Option.Option<boolean>, PostHogFeatureFlagEvaluationError>;
  /** One remote evaluation per request, or per call outside any request. */
  readonly makeRequestFlags: () => WorkspaceRequestFlags;
}

export type WorkspaceFeatureFlagSourcesLoad =
  () => Promise<WorkspaceFeatureFlagSources>;

let registeredSourcesLoader: WorkspaceFeatureFlagSourcesLoad | undefined;

/**
 * Registers the host runtime's flag sources, such as the Next.js server's,
 * as the loader's default. The host loads them lazily on the service's first
 * build.
 */
export const registerWorkspaceFeatureFlagSources = (
  load: WorkspaceFeatureFlagSourcesLoad
): void => {
  registeredSourcesLoader = load;
};

/**
 * The runtime's flag sources, loaded on the service's first build. Defaults
 * to the sources the host registered; a build without either is a defect.
 */
export class WorkspaceFeatureFlagSourcesLoader extends Context.Reference<WorkspaceFeatureFlagSourcesLoad>(
  "@deskohub-workspace/feature-flags/WorkspaceFeatureFlagSourcesLoader",
  {
    defaultValue: () => () => {
      const load = registeredSourcesLoader;
      return load === undefined
        ? Promise.reject(
            new Error("No workspace feature flag sources are registered.")
          )
        : load();
    },
  }
) {}

export const unclassifiedFlag = () =>
  new PostHogFeatureFlagEvaluationError({
    message: "PostHog feature flag definitions are unavailable.",
    cause: undefined,
  });

export class WorkspaceFeatureFlagService extends Context.Service<
  WorkspaceFeatureFlagService,
  IWorkspaceFeatureFlagService
>()("@deskohub-workspace/feature-flags/WorkspaceFeatureFlagService") {
  static from = (implementation: IWorkspaceFeatureFlagService) =>
    Layer.succeed(this, implementation);

  static make = (sources: WorkspaceFeatureFlagSources) => {
    const requestFlags = sources.makeRequestFlags();
    const constancyOf = (key: PostHogFeatureFlagKey) =>
      Effect.promise(() => sources.constancy(key));

    return WorkspaceFeatureFlagService.from({
      evaluateFlags: Effect.fn("WorkspaceFeatureFlagService.evaluateFlags")(
        (options) =>
          Effect.promise(() =>
            sources.globalValues(options?.flagKeys ?? postHogFeatureFlags.keys)
          ).pipe(
            Effect.flatMap(
              (
                globalValues
              ): ReturnType<IWorkspaceFeatureFlagService["evaluateFlags"]> =>
                globalValues === undefined
                  ? requestFlags.evaluate(options?.flagKeys)
                  : Effect.succeed({ getFlag: (key) => globalValues[key] })
            )
          )
      ),
      isEnabled: Effect.fn("WorkspaceFeatureFlagService.isEnabled")((key) =>
        Effect.promise(() => sources.globalValue(key)).pipe(
          Effect.flatMap((globalValue) =>
            globalValue === undefined
              ? requestFlags.isEnabled(key)
              : Effect.succeed(globalValue)
          )
        )
      ),
      decision: Effect.fn("WorkspaceFeatureFlagService.decision")((key) =>
        constancyOf(key).pipe(
          Effect.flatMap(
            Match.type<WorkspaceFeatureFlagConstancy>().pipe(
              Match.discriminatorsExhaustive("kind")({
                constant: ({ value }) => Effect.succeed<boolean>(value),
                "per-request": () => requestFlags.isEnabled(key),
                unclassified: () => Effect.fail(unclassifiedFlag()),
              })
            )
          )
        )
      ),
      constantValue: Effect.fn("WorkspaceFeatureFlagService.constantValue")(
        (key, options) =>
          options?.requireLiveDefinition
            ? sources.liveConstantValue(key)
            : constancyOf(key).pipe(
                Effect.flatMap(
                  Match.type<WorkspaceFeatureFlagConstancy>().pipe(
                    Match.discriminatorsExhaustive("kind")({
                      constant: ({ value }) =>
                        Effect.succeed<Option.Option<boolean>>(
                          Option.some(value)
                        ),
                      "per-request": () =>
                        Effect.succeed<Option.Option<boolean>>(Option.none()),
                      unclassified: () => Effect.fail(unclassifiedFlag()),
                    })
                  )
                )
              )
      ),
    });
  };

  static Default = Layer.unwrap(
    WorkspaceFeatureFlagSourcesLoader.pipe(
      Effect.flatMap((load) => Effect.promise(load)),
      Effect.map(WorkspaceFeatureFlagService.make)
    )
  );
}
