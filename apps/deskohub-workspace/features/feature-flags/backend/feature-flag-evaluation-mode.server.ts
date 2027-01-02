import "server-only";

import {
  classifyWorkspaceFeatureFlags,
  makeWorkspaceFeatureFlagEvaluationMode,
  readLiveWorkspaceFeatureFlagConstantValue as readLiveConstantValue,
  type WorkspaceFeatureFlagClassification,
  type WorkspaceFeatureFlagClassificationCache,
  type WorkspaceFeatureFlagSettings,
} from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-evaluation-mode";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Option } from "effect";
import { cacheLife } from "next/cache";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { installedReleaseChoices } from "./installed-release.server";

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
const nextClassificationCache: WorkspaceFeatureFlagClassificationCache = {
  unconfigured: async (classification) => {
    cacheLife("publicContent");
    return classification;
  },
  configured: (classify) =>
    readSharedSnapshot(
      "feature-flags.classify",
      classify,
      // Every source refreshes on the same cadence: a failed refresh serves
      // the last complete classification or the snapshot until the next one.
      { prerender: true, complete: { lifetime: "publicContent" } }
    ),
};

export async function classifyNextWorkspaceFeatureFlags(): Promise<WorkspaceFeatureFlagClassification> {
  const values = installedReleaseChoices();
  if (values) return { classified: true, values };
  return await classifySharedWebsiteFlags();
}

async function classifySharedWebsiteFlags(): Promise<WorkspaceFeatureFlagClassification> {
  "use cache";

  return await classifyWorkspaceFeatureFlags(
    nextClassificationCache,
    nextServerFeatureFlagSettings()
  );
}

const evaluationMode = makeWorkspaceFeatureFlagEvaluationMode(
  classifyNextWorkspaceFeatureFlags
);

/** Returns the requested values only when every requested flag is constant. */
export const getGlobalWorkspaceFeatureFlagValues = (
  keys: readonly PostHogFeatureFlagKey[]
) => evaluationMode.globalValues(keys);

export const getGlobalWorkspaceFeatureFlagValue = (
  key: PostHogFeatureFlagKey
) => evaluationMode.globalValue(key);

export const getWorkspaceFeatureFlagConstancy = (key: PostHogFeatureFlagKey) =>
  evaluationMode.constancy(key);

/** A live constant for an unattended side effect, without snapshot fallback. */
export const readLiveWorkspaceFeatureFlagConstantValue = (
  key: PostHogFeatureFlagKey
) =>
  Effect.suspend(() => {
    const installed = installedReleaseChoices();
    if (installed) return Effect.succeed(Option.some(installed[key] === true));
    return readLiveConstantValue(key, nextServerFeatureFlagSettings());
  });
