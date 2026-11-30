import "server-only";

import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { cacheLife } from "next/cache";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import {
  classifyWorkspaceFeatureFlags,
  makeWorkspaceFeatureFlagEvaluationMode,
  type WorkspaceFeatureFlagClassification,
  type WorkspaceFeatureFlagClassificationCache,
} from "./feature-flag-evaluation-mode";

export { readLiveWorkspaceFeatureFlagConstantValue } from "./feature-flag-evaluation-mode";
export type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

/** The Next.js server's classification cache, shared across requests. */
const nextClassificationCache: WorkspaceFeatureFlagClassificationCache = {
  unconfigured: async (classification) => {
    cacheLife("publicContent");
    return classification;
  },
  configured: async (classify) => {
    const { source, values } = await readSharedSnapshot(
      "feature-flags.classify",
      classify,
      // Every source refreshes on the same cadence: a failed refresh serves
      // the last complete classification or the snapshot until the next one.
      { complete: { lifetime: "publicContent" } }
    );
    return { classified: source !== "none", values };
  },
};

async function classifyNextWorkspaceFeatureFlags(): Promise<WorkspaceFeatureFlagClassification> {
  "use cache";

  return await classifyWorkspaceFeatureFlags(nextClassificationCache);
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
