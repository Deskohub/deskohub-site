import {
  registerWorkspaceFeatureFlagSources,
  WorkspaceFeatureFlagService,
} from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import { Effect, Layer } from "effect";

export {
  type IWorkspaceFeatureFlagService,
  unclassifiedFlag,
  type WorkspaceFeatureFlagConstancy,
  WorkspaceFeatureFlagService,
  type WorkspaceFeatureFlagSources,
  WorkspaceFeatureFlagSourcesLoader,
} from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";

// Lazy so Context and test mocks do not initialize server-only modules.
registerWorkspaceFeatureFlagSources(() =>
  import("./workspace-feature-flag-sources.server").then(
    ({ nextServerFeatureFlagSources }) => nextServerFeatureFlagSources
  )
);

/** Cached releases and prices must refresh when their flag input does. */
export const SharedSnapshotFeatureFlags = Layer.unwrap(
  Effect.promise(() => import("./workspace-feature-flag-sources.server")).pipe(
    Effect.map(({ snapshotFeatureFlagSources }) =>
      WorkspaceFeatureFlagService.make(snapshotFeatureFlagSources)
    )
  )
);
