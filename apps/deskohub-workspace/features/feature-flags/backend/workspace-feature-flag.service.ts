import { HostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/host-feature-flag-sources";
import { registerWorkspaceFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import { Layer } from "effect";

export {
  type IWorkspaceFeatureFlagService,
  unclassifiedFlag,
  type WorkspaceFeatureFlagConstancy,
  WorkspaceFeatureFlagService,
  type WorkspaceFeatureFlagSources,
  WorkspaceFeatureFlagSourcesLoader,
} from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";

// Lazy so Context and test mocks do not initialize server-only modules.
const loadWebsiteFeatureFlagSources = () =>
  import("./workspace-feature-flag-sources.server").then(
    ({ nextServerFeatureFlagSources }) => nextServerFeatureFlagSources
  );

registerWorkspaceFeatureFlagSources(loadWebsiteFeatureFlagSources);

/** The website as the host of backend services that require its flag sources. */
export const WebsiteFeatureFlagSources = Layer.succeed(
  HostFeatureFlagSources,
  loadWebsiteFeatureFlagSources
);
