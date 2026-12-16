import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import {
  PostHogFeatureFlagEvaluationError,
  type PostHogFeatureFlagSubject,
  type TypedPostHogFeatureFlagEvaluationSnapshot,
} from "@deskohub/analytics-posthog/feature-flags/node";
import type { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import {
  type PostHogFeatureFlagDefinitions,
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Cache, Deferred, Effect, Exit } from "effect";
import { CurrentFeatureFlagAccount } from "../../../shared/backend/workspace-request-context";
import { accountTargetFingerprint } from "./feature-flag-classification";
import type { WorkspaceFeatureFlagClassification } from "./feature-flag-evaluation-mode";
import type { WorkspaceNodeFeatureFlags } from "./node-feature-flags";
import type { RemoteEvaluationPolicy } from "./remote-evaluation-policy";
import { type FeatureFlagAudience, workspaceReleaseSubject } from "./subject";

/** Every contract flag's value for one audience; none when unavailable. */
export type RequestFlagValues = Pick<
  TypedPostHogFeatureFlagEvaluationSnapshot<PostHogFeatureFlagDefinitions>,
  "getFlag"
>;

type ConstantFlagValues =
  PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>;

type SharedEvaluations = Map<
  string,
  Deferred.Deferred<RequestFlagValues, PostHogFeatureFlagEvaluationError>
>;

/**
 * Whether the flag is on for the audience: only `true` is. A flag PostHog
 * didn't evaluate is a failed lookup, so a gate over it closes as
 * unavailable.
 */
export const isFlagEnabled = (
  flags: RequestFlagValues,
  key: PostHogFeatureFlagKey
): Effect.Effect<boolean, PostHogFeatureFlagEvaluationError> => {
  const value = flags.getFlag(key);
  return value === undefined
    ? Effect.fail(
        new PostHogFeatureFlagEvaluationError({
          message: "PostHog did not evaluate the feature flag.",
          cause: undefined,
        })
      )
    : Effect.succeed(value === true);
};

/** The evaluations one run outside any request shares. */
export const makeRunEvaluations = (): SharedEvaluations => new Map();

interface GlobalReleaseEvaluation {
  readonly distinctId: PostHogDistinctId;
  /** Sorted, so one key set is one entry. */
  readonly flagKeys: ReadonlyArray<PostHogFeatureFlagKey>;
}

/** How long an isolate reuses the global subject's complete evaluation. */
export const globalReleaseEvaluationLifetime = "60 seconds";
/** How long it reuses a failed or incomplete one before asking again. */
export const unavailableGlobalReleaseEvaluationLifetime = "15 seconds";

const closedFlagValues = (
  keys: ReadonlyArray<PostHogFeatureFlagKey>
): RequestFlagValues => {
  const closed: ConstantFlagValues = Object.fromEntries(
    keys.map((key) => [key, false])
  );
  return { getFlag: (key) => closed[key] };
};

/**
 * The first evaluation for `key` answers every later one, concurrent ones
 * included. It runs detached, so a consumer that is interrupted only stops
 * waiting; PostHog's request timeout bounds it.
 */
const shareEvaluation = (
  evaluations: SharedEvaluations,
  key: string,
  evaluation: Effect.Effect<
    RequestFlagValues,
    PostHogFeatureFlagEvaluationError
  >
): Effect.Effect<RequestFlagValues, PostHogFeatureFlagEvaluationError> =>
  Effect.suspend(() => {
    const existing = evaluations.get(key);
    if (existing) return Deferred.await(existing);
    // Claimed synchronously, so evaluations that start meanwhile wait for it.
    const result = Deferred.makeUnsafe<
      RequestFlagValues,
      PostHogFeatureFlagEvaluationError
    >();
    evaluations.set(key, result);
    return Effect.forkDetach(Deferred.into(evaluation, result)).pipe(
      Effect.andThen(Deferred.await(result))
    );
  });

/** What a runtime's request flag evaluation reads. */
export interface RequestFlagEvaluationSources {
  /** The audience of the run being served. */
  readonly audience: Effect.Effect<FeatureFlagAudience>;
  /** One coherent set of global and exact-account rules from the runtime cache. */
  readonly classification: () => Promise<WorkspaceFeatureFlagClassification>;
  /** The remote evaluation, built when first needed. */
  readonly featureFlags: Effect.Effect<WorkspaceNodeFeatureFlags>;
  readonly remoteEvaluationPolicy: Effect.Effect<RemoteEvaluationPolicy>;
}

/**
 * One runtime's request flag evaluation. Its request and global-release
 * caches live as long as the evaluation, so a runtime makes one.
 */
export const makeRequestFlagEvaluation = (
  sources: RequestFlagEvaluationSources
) => {
  const requestEvaluations = new WeakMap<WeakKey, SharedEvaluations>();

  const evaluationsOf = (
    { request }: FeatureFlagAudience,
    run: SharedEvaluations
  ): SharedEvaluations => {
    if (request === undefined) return run;
    const existing = requestEvaluations.get(request);
    if (existing) return existing;
    const created: SharedEvaluations = new Map();
    requestEvaluations.set(request, created);
    return created;
  };

  const evaluateSubjectRemotely = (
    subject: PostHogFeatureFlagSubject,
    flagKeys: ReadonlyArray<PostHogFeatureFlagKey>
  ): Effect.Effect<RequestFlagValues, PostHogFeatureFlagEvaluationError> =>
    Effect.flatMap(sources.featureFlags, (featureFlags) =>
      featureFlags.evaluateFlags({ options: { flagKeys }, subject })
    );

  const disabledFlagsWarned = new Set<PostHogFeatureFlagKey>();

  /**
   * Closes every flag that would need PostHog. Each flag is logged the first
   * time this evaluation closes it.
   */
  const closeWithoutRemoteEvaluation = (
    keys: ReadonlyArray<PostHogFeatureFlagKey>
  ): Effect.Effect<RequestFlagValues> =>
    Effect.forEach(
      keys.filter((key) => !disabledFlagsWarned.has(key)),
      (key) =>
        Effect.sync(() => disabledFlagsWarned.add(key)).pipe(
          Effect.andThen(
            Effect.logWarning(
              "Remote feature flag evaluation is disabled; the flag stays closed"
            )
          ),
          Effect.annotateLogs({
            code: "feature_flags.remote_evaluation_disabled",
            featureFlag: key,
          })
        ),
      { discard: true }
    ).pipe(Effect.as(closedFlagValues(keys)));

  let globalReleaseEvaluations:
    | Cache.Cache<
        GlobalReleaseEvaluation,
        RequestFlagValues,
        PostHogFeatureFlagEvaluationError
      >
    | undefined;

  /**
   * Only the fixed, non-recording subject reaches this cache. Account
   * conditions are evaluated separately for each request and overlaid after
   * the shared remote read.
   */
  const readGlobalReleaseEvaluation = (
    evaluation: GlobalReleaseEvaluation
  ): Effect.Effect<RequestFlagValues, PostHogFeatureFlagEvaluationError> =>
    Effect.suspend(() =>
      globalReleaseEvaluations
        ? Effect.succeed(globalReleaseEvaluations)
        : Cache.makeWith(
            ({ distinctId, flagKeys }: GlobalReleaseEvaluation) =>
              // Uninterruptible, so a cancelled request never caches its interruption.
              Effect.uninterruptible(
                evaluateSubjectRemotely(
                  { ...workspaceReleaseSubject, distinctId },
                  flagKeys
                )
              ),
            {
              capacity: 16,
              timeToLive: (exit, { flagKeys }) =>
                Exit.isSuccess(exit) &&
                flagKeys.every((key) => exit.value.getFlag(key) !== undefined)
                  ? globalReleaseEvaluationLifetime
                  : unavailableGlobalReleaseEvaluationLifetime,
            }
          ).pipe(
            // A run that raced this one may have kept its cache first.
            Effect.map((created) => (globalReleaseEvaluations ??= created))
          )
    ).pipe(Effect.flatMap((cache) => Cache.get(cache, evaluation)));

  const evaluateRemotely = (
    subject: PostHogFeatureFlagSubject,
    keys: ReadonlyArray<PostHogFeatureFlagKey>,
    policy: RemoteEvaluationPolicy
  ): Effect.Effect<RequestFlagValues, PostHogFeatureFlagEvaluationError> => {
    if (policy === "disabled") return closeWithoutRemoteEvaluation(keys);
    return subject.distinctId === workspaceReleaseSubject.distinctId
      ? readGlobalReleaseEvaluation({
          distinctId: subject.distinctId,
          flagKeys: [...keys].sort(),
        })
      : evaluateSubjectRemotely(subject, keys);
  };

  /**
   * Resolve exact account rules before deciding whether a remote call is
   * needed. A request for just those flags must not also fetch an unrelated
   * remote flag. All remaining remote reads still share one batched call.
   */
  const evaluateRequestFlags = (
    run: SharedEvaluations,
    keys: readonly PostHogFeatureFlagKey[] = postHogFeatureFlags.keys
  ): Effect.Effect<RequestFlagValues, PostHogFeatureFlagEvaluationError> =>
    Effect.gen(function* () {
      const classification = yield* Effect.promise(sources.classification);
      if (keys.every((key) => classification.values[key] !== undefined)) {
        return { getFlag: (key) => classification.values[key] };
      }
      const policy = yield* sources.remoteEvaluationPolicy;
      // A per-visitor decision must still read the request to stay out of
      // Next's stored shell. Outside production it needs no account lookup.
      const audience = yield* policy === "allowed"
        ? sources.audience
        : Effect.provideService(
            sources.audience,
            CurrentFeatureFlagAccount,
            Effect.succeed(undefined)
          );
      const { subject } = audience;
      const local = localFlagValues(classification, audience.account, policy);
      if (keys.every((key) => local[key] !== undefined)) {
        return { getFlag: (key) => local[key] };
      }
      const remote = yield* shareEvaluation(
        evaluationsOf(audience, run),
        subject.distinctId,
        evaluateRemotely(
          subject,
          postHogFeatureFlags.keys.filter((key) => local[key] === undefined),
          policy
        )
      );
      return { getFlag: (key) => local[key] ?? remote.getFlag(key) };
    });

  return { evaluateRequestFlags };
};

/** Preview and development releases still require a constant or an override. */
const localFlagValues = (
  { values, accountTargets }: WorkspaceFeatureFlagClassification,
  account: PostHogDistinctId | undefined,
  policy: RemoteEvaluationPolicy
): ConstantFlagValues => {
  if (!accountTargets) return values;
  const fingerprint =
    policy === "allowed" && account !== undefined
      ? accountTargetFingerprint(account)
      : undefined;
  const decisions: Partial<Record<PostHogFeatureFlagKey, boolean>> = {};
  for (const key of postHogFeatureFlags.keys) {
    const targets = accountTargets[key];
    if (targets)
      decisions[key] =
        fingerprint !== undefined && targets.includes(fingerprint);
  }
  return { ...decisions, ...values };
};
