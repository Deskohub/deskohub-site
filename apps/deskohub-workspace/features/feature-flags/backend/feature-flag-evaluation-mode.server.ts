import "server-only";

import { loadPostHogFeatureFlagDefinitions } from "@deskohub/analytics-posthog/feature-flags/management";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Option } from "effect";
import { cacheLife } from "next/cache";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { postHogFeatureFlagSnapshot } from "../generated/flag-snapshot";
import {
  type ConstantFeatureFlagValues,
  makeFeatureFlagClassifier,
} from "./feature-flag-classification";
import type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

/** Returns the requested values only when every requested flag is constant. */
export async function getGlobalWorkspaceFeatureFlagValues(
  keys: readonly PostHogFeatureFlagKey[]
): Promise<ConstantFeatureFlagValues | undefined> {
  const { values } = await classifyWorkspaceFeatureFlags();
  if (!keys.every((key) => Object.hasOwn(values, key))) return undefined;

  return Object.fromEntries(keys.map((key) => [key, values[key]]));
}

export async function getGlobalWorkspaceFeatureFlagValue(
  key: PostHogFeatureFlagKey
) {
  return (await classifyWorkspaceFeatureFlags()).values[key];
}

export type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

export async function getWorkspaceFeatureFlagConstancy(
  key: PostHogFeatureFlagKey
): Promise<WorkspaceFeatureFlagConstancy> {
  const { classified, values } = await classifyWorkspaceFeatureFlags();
  const value = values[key];
  if (value !== undefined) return { kind: "constant", value };
  return classified ? { kind: "per-request" } : { kind: "unclassified" };
}

/** A live constant for an unattended side effect, without snapshot fallback. */
export const readLiveWorkspaceFeatureFlagConstantValue = Effect.fn(
  "readLiveWorkspaceFeatureFlagConstantValue"
)(function* (key: PostHogFeatureFlagKey) {
  const override = postHogRuntimeConfig.featureFlagOverrides?.[key];
  if (override !== undefined) return Option.some(override);
  if (env.VERCEL_ENV !== "production") return Option.none<boolean>();

  const {
    POSTHOG_API_KEY: apiKey,
    POSTHOG_API_HOST: host,
    POSTHOG_PROJECT_ID: projectId,
  } = env;
  if (!(apiKey && host && projectId))
    return yield* Effect.fail("configuration-unavailable" as const);
  const definitions = yield* loadPostHogFeatureFlagDefinitions({
    apiKey,
    host: new URL(host),
    projectId,
  });
  return Option.fromNullishOr(
    definitions.find((flag) => flag.key === key)?.constantEnabledValue
  );
});

/** Remembers this process's last complete classification across refreshes. */
const classifyFeatureFlags = makeFeatureFlagClassifier({
  snapshot: postHogFeatureFlagSnapshot,
});

/**
 * The constant flags, and whether any classification backs them. Without
 * management configuration every flag but the overrides is decided per
 * request; that counts as classified, since nothing failed.
 */
interface WorkspaceFeatureFlagClassification {
  readonly classified: boolean;
  readonly values: ConstantFeatureFlagValues;
}

async function classifyWorkspaceFeatureFlags(): Promise<WorkspaceFeatureFlagClassification> {
  "use cache";

  const overrides = postHogRuntimeConfig.featureFlagOverrides ?? {};
  const apiKey = env.POSTHOG_API_KEY;
  const host = env.POSTHOG_API_HOST;
  const projectId = env.POSTHOG_PROJECT_ID;
  if (!(apiKey && host && projectId)) {
    cacheLife("publicContent");
    return { classified: true, values: overrides };
  }

  const { source, values } = await readSharedSnapshot(
    "feature-flags.classify",
    classifyFeatureFlags({
      definitions: Effect.suspend(() =>
        loadPostHogFeatureFlagDefinitions({
          apiKey,
          host: new URL(host),
          projectId,
        })
      ),
      overrides,
    }),
    // Every source refreshes on the same cadence: a failed refresh serves
    // the last complete classification or the snapshot until the next one.
    { complete: { lifetime: "publicContent" } }
  );

  return { classified: source !== "none", values };
}
