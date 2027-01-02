import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { createBackendEnvSchema } from "./workspace-env.schema";

/** The backend's environment contract bound to the generated feature flags. */
export const { backendEnvSchema, backendEnvironmentChecks } =
  createBackendEnvSchema(postHogFeatureFlags.keys);
