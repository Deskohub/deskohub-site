import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { createWorkspaceEnvSchemas } from "./workspace-env.schema";

/** The Workspace environment schemas bound to the generated feature flags. */
export const { createEnvironmentSchema, workspaceServerEnvSchema } =
  createWorkspaceEnvSchemas(postHogFeatureFlags.keys);
