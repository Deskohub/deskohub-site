import "server-only";

import {
  type LiveFlagRead,
  ShareLiveFeatureFlags,
} from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-classification";
import {
  classifyWorkspaceFeatureFlags,
  makeWorkspaceFeatureFlagEvaluationMode,
  readLiveWorkspaceFeatureFlagConstantValue as readLiveConstantValue,
  type WorkspaceFeatureFlagClassification,
  type WorkspaceFeatureFlagClassificationCache,
  type WorkspaceFeatureFlagSettings,
} from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-evaluation-mode";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, identity, Option } from "effect";
import { cacheLife } from "next/cache";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import {
  remainingFlagLifetime,
  shareGlobalFeatureFlags,
} from "./global-flag-cache.server";

export type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

/** The flag settings of the Next.js server's validated environment. */
const nextServerFeatureFlagSettings = (): WorkspaceFeatureFlagSettings => {
  const {
    POSTHOG_API_KEY: apiKey,
    POSTHOG_API_HOST: host,
    POSTHOG_PROJECT_ID: projectId,
  } = env;
  return {
    environment: env.VERCEL_ENV,
    overrides: postHogRuntimeConfig.featureFlagOverrides ?? {},
    management:
      apiKey && host && projectId
        ? Option.some({ apiKey, host: new URL(host), projectId })
        : Option.none(),
  };
};

/** The Next.js server's classification cache, shared across requests. */
const nextClassificationCache = (
  share: (live: LiveFlagRead) => LiveFlagRead
): WorkspaceFeatureFlagClassificationCache => ({
  unconfigured: async (classification) => {
    cacheLife("publicContent");
    return classification;
  },
  configured: (classify) =>
    readSharedSnapshot(
      "feature-flags.classify",
      classify.pipe(Effect.provideService(ShareLiveFeatureFlags, share)),
      // A regional hit also sets a shorter revalidation time. Next uses
      // the minimum, preserving the original refresh deadline.
      { prerender: true, complete: { lifetime: "publicContent" } }
    ),
});

async function readFlagClassification(refreshAfter?: number) {
  "use cache";

  let readAt: number | undefined;
  const share = (live: LiveFlagRead) =>
    shareGlobalFeatureFlags(live, (time) => {
      readAt = time;
    });
  const classification = await classifyWorkspaceFeatureFlags(
    nextClassificationCache(refreshAfter === undefined ? share : identity),
    nextServerFeatureFlagSettings()
  );
  return { classification, readAt };
}

export const classifyNextWorkspaceFeatureFlags =
  async (): Promise<WorkspaceFeatureFlagClassification> =>
    (await readFlagClassification()).classification;

const evaluationMode = makeWorkspaceFeatureFlagEvaluationMode(
  classifyNextWorkspaceFeatureFlags
);

const snapshotMode = makeWorkspaceFeatureFlagEvaluationMode(async () => {
  const { classification, readAt } = await readFlagClassification();
  if (readAt === undefined) return classification;

  // An explicit outer profile overrides the nested entry's lifetime.
  // With less than a second left, zero would remove the static shell and
  // one would extend the deadline. Share one refresh keyed by the old read.
  const revalidate = remainingFlagLifetime(readAt);
  if (!revalidate) return (await readFlagClassification(readAt)).classification;
  cacheLife({ revalidate });
  return classification;
});

/** Returns the requested values only when every requested flag is constant. */
export const getGlobalWorkspaceFeatureFlagValues = (
  keys: readonly PostHogFeatureFlagKey[]
) => evaluationMode.globalValues(keys);

export const getGlobalWorkspaceFeatureFlagValue = (
  key: PostHogFeatureFlagKey
) => evaluationMode.globalValue(key);

export const getWorkspaceFeatureFlagConstancy = (
  key: PostHogFeatureFlagKey,
  scope?: "snapshot"
) => (scope === "snapshot" ? snapshotMode : evaluationMode).constancy(key);

/** A live constant for an unattended side effect, without snapshot fallback. */
export const readLiveWorkspaceFeatureFlagConstantValue = (
  key: PostHogFeatureFlagKey
) => readLiveConstantValue(key, nextServerFeatureFlagSettings());
