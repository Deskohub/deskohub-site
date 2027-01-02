import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Layer, Option } from "effect";
import {
  featureFlagSourcesOf,
  HostFeatureFlagSources,
} from "./host-feature-flag-sources";

/**
 * Flag sources whose release switches are the same for everyone, `isOpen` at
 * each read, as in a process that reads PostHog's definitions. Handlers take
 * them as the host's.
 */
export const releasedWhile = (
  isOpen: (key: PostHogFeatureFlagKey) => boolean
) => {
  const host = Layer.succeed(HostFeatureFlagSources, async () => ({
    globalValues: async (keys) =>
      Object.fromEntries(keys.map((key) => [key, isOpen(key)])),
    globalValue: async (key) => isOpen(key),
    constancy: async (key) => ({ kind: "constant", value: isOpen(key) }),
    liveConstantValue: (key) => Effect.sync(() => Option.some(isOpen(key))),
    makeRequestFlags: () => ({
      evaluate: () =>
        Effect.die(new Error("A constant switch needs no evaluation")),
      isEnabled: (key) => Effect.sync(() => isOpen(key)),
    }),
  }));
  return Layer.merge(host, featureFlagSourcesOf(host));
};

/** Flag sources whose only open release switches are `open`. */
export const onlyReleased = (...open: readonly PostHogFeatureFlagKey[]) =>
  releasedWhile((key) => open.includes(key));
