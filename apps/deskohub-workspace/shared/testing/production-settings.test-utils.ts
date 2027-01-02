import { websiteServerEnvSchema } from "@/env.schema";
import { requiredBackendSettings } from "@/remaining-backend-uses";

/**
 * Synthetic values for every setting production requires, by its own contract,
 * and the test environment leaves unset. A container host needs no more.
 */
export const containerProductionSettings: Readonly<Record<string, string>> =
  Object.fromEntries(
    [...requiredBackendSettings]
      .filter((name) => process.env[name] === undefined)
      .map((name) => [name, `synthetic-${name.toLowerCase()}`])
  );

/** The same for production on Vercel, which also calls the backend. */
export const vercelProductionSettings: Readonly<Record<string, string>> = {
  ...containerProductionSettings,
  WORKSPACE_API_ORIGIN: "https://api.workspace.deskohub.invalid",
  WORKSPACE_FRONTEND_SERVICE_ACCOUNT: "synthetic-service-account",
  WORKSPACE_GCP_PROJECT_NUMBER: "1",
  WORKSPACE_WIF_POOL: "synthetic-pool",
  WORKSPACE_WIF_PROVIDER: "synthetic-provider",
  ...Object.fromEntries(
    Object.keys(websiteServerEnvSchema.fields)
      .filter((name) => name.endsWith("_TRANSPORT"))
      .map((name) => [name, "rpc"])
  ),
};
