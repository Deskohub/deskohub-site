import { createHash } from "node:crypto";
import type {
  PostHogFeatureFlagOverrides,
  PostHogFeatureFlagSnapshot,
} from "@deskohub/analytics-posthog/feature-flags";
import {
  type PostHogFeatureFlagDefinition,
  type PostHogFeatureFlagError,
  postHogFeatureFlagFailureLogFields,
} from "@deskohub/analytics-posthog/feature-flags/management";
import type { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import { isPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import {
  type PostHogFeatureFlagDefinitions,
  type PostHogFeatureFlagKey,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Clock, Context, Duration, Effect, identity } from "effect";

/** How old a generated snapshot may be and still stand in for PostHog. */
export const featureFlagSnapshotMaxAge = Duration.days(7);

/** How far ahead of this clock a snapshot's read instant may be. */
const clockSkewAllowance = Duration.minutes(5);

/** The flags whose value is the same for every request. */
export type ConstantFeatureFlagValues =
  PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>;

/** Only account fingerprints cross the server's shared classification cache. */
export const accountTargetFingerprint = (id: PostHogDistinctId) =>
  createHash("sha256").update(id).digest("base64url");

export type AccountFlagTargets = Readonly<
  Partial<Record<PostHogFeatureFlagKey, readonly string[]>>
>;

export type LiveFlagRead = Effect.Effect<
  {
    readonly accountTargets: AccountFlagTargets;
    readonly constants: ConstantFeatureFlagValues;
  },
  PostHogFeatureFlagError
>;

/** A host can share a confirmed read before local fallback and overrides. */
export const ShareLiveFeatureFlags = Context.Reference<
  (read: LiveFlagRead) => LiveFlagRead
>("@deskohub-workspace/feature-flags/ShareLiveFeatureFlags", {
  defaultValue: () => identity,
});

const classifyDefinitions = (
  definitions: readonly PostHogFeatureFlagDefinition[]
) => ({
  accountTargets: accountTargets(definitions),
  constants: contractConstants(
    definitions.map(({ constantEnabledValue, key }) => [
      key,
      constantEnabledValue,
    ])
  ),
});

const accountTargets = (
  definitions: readonly PostHogFeatureFlagDefinition[]
) => {
  const targets: Partial<Record<PostHogFeatureFlagKey, readonly string[]>> = {};
  for (const { key, exactDistinctIds } of definitions) {
    if (
      isContractKey(key) &&
      exactDistinctIds?.length &&
      exactDistinctIds.every(isPostHogAccountDistinctId)
    ) {
      targets[key] = exactDistinctIds.map(accountTargetFingerprint);
    }
  }
  return targets;
};

/**
 * Where a classification's constants came from: PostHog now, the last
 * complete PostHog answer in this process, the generated snapshot, or
 * nowhere, which leaves only the overrides constant.
 */
type FeatureFlagClassificationSource =
  | "live"
  | "last-known"
  | "snapshot"
  | "none";

export interface FeatureFlagClassification {
  readonly source: FeatureFlagClassificationSource;
  /** Never kept as last-known values or written into the generated snapshot. */
  readonly accountTargets?: AccountFlagTargets;
  /** Constant flags, with the overrides applied last. */
  readonly values: ConstantFeatureFlagValues;
}

/**
 * Classifies the contract flags from PostHog's definitions. When PostHog
 * can't list them, it keeps the last complete answer this process received,
 * however old, else the generated snapshot while it's at most
 * `featureFlagSnapshotMaxAge` old. Overrides win over every source.
 */
export const makeFeatureFlagClassifier = ({
  snapshot,
}: {
  readonly snapshot:
    | PostHogFeatureFlagSnapshot<PostHogFeatureFlagKey>
    | undefined;
}) => {
  let lastKnown: ConstantFeatureFlagValues | undefined;
  let reportedUnusableSnapshot = false;

  const fallback = Effect.gen(function* () {
    if (lastKnown) {
      return { source: "last-known", constants: lastKnown } as const;
    }

    const now = yield* Clock.currentTimeMillis;
    if (snapshot && isFresh(Date.parse(snapshot.generatedAt), now)) {
      return {
        source: "snapshot",
        constants: contractConstants(Object.entries(snapshot.constantValues)),
      } as const;
    }

    if (!reportedUnusableSnapshot) {
      reportedUnusableSnapshot = true;
      yield* Effect.logWarning(
        "PostHog feature flag snapshot is missing or too old to classify flags.",
        { generatedAt: snapshot?.generatedAt }
      );
    }
    return { source: "none", constants: {} } as const;
  });

  return ({
    definitions,
    overrides,
  }: {
    readonly definitions: Effect.Effect<
      readonly PostHogFeatureFlagDefinition[],
      PostHogFeatureFlagError
    >;
    readonly overrides: ConstantFeatureFlagValues;
  }): Effect.Effect<FeatureFlagClassification> =>
    ShareLiveFeatureFlags.pipe(
      Effect.flatMap((share) =>
        share(Effect.map(definitions, classifyDefinitions))
      ),
      Effect.map((flags) => ({ ...flags, source: "live" as const })),
      Effect.tap(({ constants }) =>
        Effect.sync(() => {
          lastKnown = constants;
        })
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          error.message,
          postHogFeatureFlagFailureLogFields(error)
        ).pipe(Effect.andThen(fallback))
      ),
      Effect.map(
        (classification): FeatureFlagClassification => ({
          source: classification.source,
          ...(classification.source === "live" &&
            Object.keys(classification.accountTargets).length > 0 && {
              accountTargets: classification.accountTargets,
            }),
          values: { ...classification.constants, ...overrides },
        })
      )
    );
};

/** Within the age limit, allowing a little clock skew for future instants. */
const isFresh = (readAt: number, now: number) => {
  const age = now - readAt;
  return (
    age >= -Duration.toMillis(clockSkewAllowance) &&
    age <= Duration.toMillis(featureFlagSnapshotMaxAge)
  );
};

/** Keeps the contract keys whose value is constant. */
const contractConstants = (
  entries: Iterable<readonly [string, boolean | null | undefined]>
): ConstantFeatureFlagValues => {
  const values: Partial<Record<PostHogFeatureFlagKey, boolean>> = {};
  for (const [key, value] of entries) {
    if (value === null || value === undefined || !isContractKey(key)) continue;
    values[key] = value;
  }
  return values;
};

const isContractKey = (key: string): key is PostHogFeatureFlagKey =>
  postHogFeatureFlags.keys.some((contractKey) => contractKey === key);
