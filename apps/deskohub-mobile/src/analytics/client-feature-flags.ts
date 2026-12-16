/**
 * PostHog feature flag keys evaluated remotely by the mobile client SDK.
 *
 * Keep this list empty while releases are read from the server:
 * `posthog-react-native` reads `disableRemoteFeatureFlags` only at client
 * construction (it cannot be toggled at runtime), so enabling remote flags
 * causes `/flags` requests on startup and on every identity change
 * (`identify`, `reset`).
 *
 * Add a key here only when a screen intentionally consumes a client-side
 * PostHog flag through `useFeatureFlagEnabled`. Outside production, remote
 * flag evaluation stays disabled regardless of this list.
 */
export const registeredClientFeatureFlags =
  [] as const satisfies readonly string[];

export type RegisteredClientFeatureFlag =
  (typeof registeredClientFeatureFlags)[number];

/** Normalizes a client feature-flag registration list to non-empty keys. */
export const normalizeClientFeatureFlags = (
  flags: readonly string[]
): ReadonlySet<string> =>
  new Set(flags.map((flag) => flag.trim()).filter((flag) => flag !== ""));
