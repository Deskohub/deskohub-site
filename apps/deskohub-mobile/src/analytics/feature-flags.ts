import { useSyncExternalStore } from "react";
import {
  resolveSampleDataMode,
  resolveSampleFeatureFlags,
} from "../customer-api/sample-data-mode";
import { type AnalyticsController, analytics } from "./analytics";

export {
  type RegisteredClientFeatureFlag,
  registeredClientFeatureFlags,
} from "./client-feature-flags";

// A development build's sample data may switch flags on for screenshots of
// what they gate; Metro inlines the env, so release builds read none.
const readSampleFeatureFlags = () =>
  resolveSampleFeatureFlags({
    mode: resolveSampleDataMode({
      isDevelopmentBuild: __DEV__,
      flag: process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_DATA,
      kind: process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_KIND,
    }),
    flags: process.env.EXPO_PUBLIC_ACCOUNT_SAMPLE_FLAGS,
  });

let cachedReleaseSampleFlags: ReadonlySet<string> | undefined;
const sampleFeatureFlagOn = (flag: string) => {
  if (__DEV__) return readSampleFeatureFlags().has(flag);
  cachedReleaseSampleFlags ??= readSampleFeatureFlags();
  return cachedReleaseSampleFlags.has(flag);
};

/**
 * Whether a flag value turns the feature on: a variant counts as on, and no
 * value yet gives the caller's fallback.
 */
export const resolveFeatureFlagEnabled = (
  value: boolean | string | undefined,
  fallback: boolean
): boolean => (value === undefined ? fallback : value !== false);

export const createFeatureFlags = (
  controller: Pick<AnalyticsController, "featureFlag" | "subscribeFeatureFlags">
) => ({
  /**
   * Whether a PostHog feature flag is on for the settled identity. Returns
   * `fallback` until flags load, without analytics consent, when the flag is
   * not registered in `registeredClientFeatureFlags`, and again after consent
   * is withdrawn; a flag the sample data switches on is on.
   */
  useFeatureFlagEnabled: (flag: string, fallback: boolean): boolean => {
    const read = () =>
      sampleFeatureFlagOn(flag) ||
      resolveFeatureFlagEnabled(controller.featureFlag(flag), fallback);
    return useSyncExternalStore(controller.subscribeFeatureFlags, read, read);
  },
});

/**
 * Whether a PostHog feature flag is on for the settled identity. Returns
 * `fallback` until flags load, without analytics consent, when the flag is
 * not registered in `registeredClientFeatureFlags`, and again after consent
 * is withdrawn; a flag the sample data switches on is on.
 */
export const { useFeatureFlagEnabled } = createFeatureFlags(analytics);
