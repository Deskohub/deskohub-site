import { createWorkspaceEnvSchemas } from "@deskohub/workspace-backend/shared/env/workspace-env.schema";
import { postHogFeatureFlags } from "./features/feature-flags/generated/contract";

export const { createEnvironmentSchema, workspaceServerEnvSchema } =
  createWorkspaceEnvSchemas(postHogFeatureFlags.keys);
