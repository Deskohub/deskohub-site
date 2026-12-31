import "server-only";

import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect } from "effect";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { type GlobalRelease, globalRelease } from "./global-release";
import { installedReleaseChoices } from "./installed-release.server";
import { WorkspaceFeatureFlagService } from "./workspace-feature-flag.service";

export async function loadGlobalRelease(
  flag: PostHogFeatureFlagKey
): Promise<GlobalRelease> {
  const installed = installedReleaseChoices();
  if (installed) return installed[flag] ? "on" : "off";
  return await loadSharedRelease(flag);
}

/**
 * Whether the flag is released for every visitor, read without the request,
 * so static output and cached shells can depend on it. A release that can't
 * be read counts as undecided, shared as long as a release that can.
 *
 * `minutes` keeps it in the route's App Shell, which needs a `stale` of at
 * least five minutes, while it still revalidates every minute.
 */
async function loadSharedRelease(
  flag: PostHogFeatureFlagKey
): Promise<GlobalRelease> {
  "use cache";

  return await readSharedSnapshot(
    "feature-flags.global-release",
    WorkspaceFeatureFlagService.pipe(
      Effect.flatMap((featureFlags) => featureFlags.constantValue(flag)),
      Effect.map(globalRelease),
      Effect.annotateLogs({ flag }),
      Effect.provide(WorkspaceFeatureFlagService.Default)
    ),
    {
      prerender: true,
      complete: { lifetime: "minutes" },
      failure: {
        failureCode: "feature_flags.global_release.load_failed",
        fallback: (): GlobalRelease => "undecided",
        lifetime: "minutes",
      },
    }
  );
}
