import { registerWorkspaceFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";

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
