import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { workspaceClientEnvSchema } from "@deskohub/workspace-domain/shared/env/client-env.schema";
import { Record } from "effect";
import { createWorkspaceEnv, type WorkspaceRuntimeEnv } from "./workspace-env";
import { createWorkspaceEnvSchemas } from "./workspace-env.schema";

const featureFlagKeys = ["synthetic_flag"] as const;
const { workspaceServerEnvSchema } = createWorkspaceEnvSchemas(featureFlagKeys);

const unsetEnvironment = Record.map(
  { ...workspaceServerEnvSchema.fields, ...workspaceClientEnvSchema.fields },
  () => undefined
);

// Synthetic values for every required variable of a development deployment;
// each case overrides only the variables it is about.
const runtimeEnv = (
  overrides: Partial<WorkspaceRuntimeEnv>
): WorkspaceRuntimeEnv => ({
  ...unsetEnvironment,
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  CHECKOUT_PAY_STATE_KEYS: "synthetic-pay-state-keys",
  CLOUDINARY_API_KEY: "synthetic-cloudinary-key",
  CLOUDINARY_API_SECRET: "synthetic-cloudinary-secret",
  DATABASE_URL: "postgres://synthetic@localhost:5432/workspace",
  DOTYPOS_API_URL: "https://dotypos.example",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh-token",
  GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
  GOOGLE_CALENDAR_SALES_ID: "sales",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("calendar"),
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "synthetic-device",
  NEXI_API_KEY: "synthetic-nexi-key",
  NEXI_API_ORIGIN: "https://nexi.example",
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
  NEXT_PUBLIC_VERCEL_ENV: "development",
  POSTHOG_API_HOST: "https://posthog.example",
  POSTHOG_INGEST_HOST: "https://posthog.example",
  RESEND_WEBHOOK_SECRET: "synthetic-webhook-secret",
  VERCEL_ENV: "development",
  VERCEL_PROJECT_PRODUCTION_URL: "workspace.example",
  VERCEL_URL: "preview.workspace.example",
  ...overrides,
});

const parse = (overrides: Partial<WorkspaceRuntimeEnv>) =>
  createWorkspaceEnv({ featureFlagKeys, runtimeEnv: runtimeEnv(overrides) });

const rejection = (overrides: Partial<WorkspaceRuntimeEnv>) => {
  try {
    parse(overrides);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected the workspace environment to be rejected.");
};

describe("createWorkspaceEnv", () => {
  test("decodes a valid environment, including contract flag overrides", () => {
    const env = parse({
      POSTHOG_FEATURE_FLAG_OVERRIDES: '{"synthetic_flag":true}',
    });

    expect(env.DATABASE_URL).toBe(
      "postgres://synthetic@localhost:5432/workspace"
    );
    expect(env.POSTHOG_FEATURE_FLAG_OVERRIDES).toEqual({
      synthetic_flag: true,
    });
    expect(env.POSTHOG_SERVICE_NAME).toBe("deskohub-workspace");
  });

  test("treats empty strings as unset", () => {
    expect(rejection({ DATABASE_URL: "" })).toContain("DATABASE_URL");
  });

  test("rejects a contract flag override that is not a boolean", () => {
    expect(
      rejection({ POSTHOG_FEATURE_FLAG_OVERRIDES: '{"synthetic_flag":1}' })
    ).toContain("Invalid PostHog feature flag override configuration.");
  });

  test("allows flag overrides only outside production", () => {
    const overrides = '{"synthetic_flag":false}';

    expect(
      parse({
        POSTHOG_FEATURE_FLAG_OVERRIDES: overrides,
        VERCEL_ENV: "preview",
        EMAIL_API_KEY: "re_test",
      }).POSTHOG_FEATURE_FLAG_OVERRIDES
    ).toEqual({ synthetic_flag: false });
    expect(
      rejection({
        POSTHOG_FEATURE_FLAG_OVERRIDES: overrides,
        VERCEL_ENV: "production",
      })
    ).toContain("Invalid PostHog feature flag override configuration.");
  });

  test("requires a container host to name its origin and client address header", () => {
    const message = rejection({ WORKSPACE_RUNTIME_HOST: "container" });

    expect(message).toContain("WORKSPACE_PUBLIC_ORIGIN");
    expect(message).toContain("WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER");
  });

  test("accepts only an https origin for the webhooks service", () => {
    expect(
      parse({ WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.workspace.example" })
        .WORKSPACE_WEBHOOKS_ORIGIN
    ).toBe("https://webhooks.workspace.example");
    for (const origin of [
      "http://webhooks.workspace.example",
      "https://webhooks.workspace.example/webhooks",
    ]) {
      expect(rejection({ WORKSPACE_WEBHOOKS_ORIGIN: origin })).toContain(
        "WORKSPACE_WEBHOOKS_ORIGIN"
      );
    }
  });

  test("rejects mock payments in production", () => {
    expect(
      rejection({
        VERCEL_ENV: "production",
        WORKSPACE_PAYMENT_PROVIDER: "mock",
      })
    ).toContain("WORKSPACE_PAYMENT_PROVIDER");
  });

  test("reports invalid secrets without echoing their values", () => {
    const secret = "synthetic-weak-secret";
    const message = rejection({
      BETTER_AUTH_SECRETS: secret,
      VERCEL_ENV: "production",
    });

    expect(message).toContain("BETTER_AUTH_SECRETS");
    expect(message).toContain("Invalid Better Auth secret configuration.");
    expect(message).not.toContain(secret);
  });
});
