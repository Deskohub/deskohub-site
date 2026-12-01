import "server-only";

import { makeWorkspaceNodeFeatureFlags } from "@deskohub/workspace-backend/features/feature-flags/backend/node-feature-flags";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";

export const nodeFeatureFlags =
  makeWorkspaceNodeFeatureFlags(postHogRuntimeConfig);
