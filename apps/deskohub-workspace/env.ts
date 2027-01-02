import { createWorkspaceEnv as createHostEnv } from "@deskohub/workspace-backend/shared/env/workspace-env";
import type { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";
import { accountingSnapshotKeySetting } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import { Schema } from "effect";
import type { workspaceClientEnvSchema } from "./client-env.schema";
import {
  type AccountingSnapshotKeys,
  type BackendEnv,
  createEnvironmentSchema,
  type WebsiteEnv,
  type websiteServerEnvSchema,
} from "./env.schema";
import { selectDeploymentStageSetting } from "./shared/deployment/deployment-stage-setting.js";

// The Vercel stage identifies its host even when Workspace sets another stage.
export const vercelHostStage = process.env.VERCEL_ENV;

/** Every variable the website reads, as raw strings. */
export type WorkspaceRuntimeEnv = Readonly<
  Record<
    | keyof typeof backendEnvSchema.fields
    | keyof typeof websiteServerEnvSchema.fields
    | keyof typeof workspaceClientEnvSchema.fields,
    string | undefined
  >
>;

export const getAccountingDocumentSnapshotSecret = (keyId: string) =>
  process.env[accountingSnapshotKeySetting(keyId)];

/**
 * Every snapshot key this deployment holds, and the active one even when it is
 * missing, by its environment variable name. Rotation adds a variable and
 * needs no change here.
 */
export const readAccountingDocumentSnapshotSecrets =
  (): AccountingSnapshotKeys => {
    const activeKeyId = process.env.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID;
    const names = new Set(
      Object.keys(process.env).filter((name) =>
        name.startsWith(accountingSnapshotKeySetting(""))
      )
    );
    if (activeKeyId) names.add(accountingSnapshotKeySetting(activeKeyId));
    return Object.fromEntries(
      [...names].sort().map((name) => [name, process.env[name]])
    );
  };

/**
 * Validates a runtime environment for its deployment stage, reporting failures
 * without echoing configured values.
 */
export const createWorkspaceEnv = (
  runtimeEnv: WorkspaceRuntimeEnv,
  {
    accountingSnapshotKeys = readAccountingDocumentSnapshotSecrets(),
    building = false,
  }: {
    readonly accountingSnapshotKeys?: AccountingSnapshotKeys;
    readonly building?: boolean;
  } = {}
) =>
  createHostEnv({
    environmentSchema: Schema.toStandardSchemaV1(
      createEnvironmentSchema({
        accountingSnapshotKeys,
        building,
        host: runtimeEnv.WORKSPACE_RUNTIME_HOST,
        stage: runtimeEnv.VERCEL_ENV,
      })
    ),
    runtimeEnv,
  });

// The statically named `process.env` reads that Next requires.
const runtimeEnv: WorkspaceRuntimeEnv = {
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID:
    process.env.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID,
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  DATABASE_URL: process.env.DATABASE_URL,
  BETTER_AUTH_SECRETS: process.env.BETTER_AUTH_SECRETS,
  DOTYPOS_API_TIMEOUT: process.env.DOTYPOS_API_TIMEOUT,
  DOTYPOS_API_URL: process.env.DOTYPOS_API_URL,
  DOTYPOS_BRANCH_ID: process.env.DOTYPOS_BRANCH_ID,
  DOTYPOS_CLIENT_ID: process.env.DOTYPOS_CLIENT_ID,
  DOTYPOS_CLIENT_SECRET: process.env.DOTYPOS_CLIENT_SECRET,
  DOTYPOS_CLOUD_ID: process.env.DOTYPOS_CLOUD_ID,
  DOTYPOS_EMPLOYEE_ID: process.env.DOTYPOS_EMPLOYEE_ID,
  DOTYPOS_REFRESH_TOKEN: process.env.DOTYPOS_REFRESH_TOKEN,
  DOTYPOS_RESERVATION_WEBHOOK_SECRET:
    process.env.DOTYPOS_RESERVATION_WEBHOOK_SECRET,
  EMAIL_API_KEY: process.env.EMAIL_API_KEY,
  EMAIL_CAMPAIGN_ADMIN_INBOX: process.env.EMAIL_CAMPAIGN_ADMIN_INBOX,
  EMAIL_CAMPAIGN_FROM: process.env.EMAIL_CAMPAIGN_FROM,
  EMAIL_CAMPAIGN_REPLY_TO: process.env.EMAIL_CAMPAIGN_REPLY_TO,
  GOOGLE_CALENDAR_PRIVATE_KEY: process.env.GOOGLE_CALENDAR_PRIVATE_KEY,
  GOOGLE_CALENDAR_SALES_ID: process.env.GOOGLE_CALENDAR_SALES_ID,
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL:
    process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL,
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID:
    process.env.GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID,
  GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
  IGLOOHOME_API_TIMEOUT: process.env.IGLOOHOME_API_TIMEOUT,
  IGLOOHOME_API_URL: process.env.IGLOOHOME_API_URL,
  IGLOOHOME_AUTH_URL: process.env.IGLOOHOME_AUTH_URL,
  IGLOOHOME_CLIENT_ID: process.env.IGLOOHOME_CLIENT_ID,
  IGLOOHOME_CLIENT_SECRET: process.env.IGLOOHOME_CLIENT_SECRET,
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID:
    process.env.IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID,
  RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET,
  REVIEW_ACCOUNT_CREDENTIALS: process.env.REVIEW_ACCOUNT_CREDENTIALS,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
  ANDROID_DEBUG_SIGNING_CERT_SHA256:
    process.env.ANDROID_DEBUG_SIGNING_CERT_SHA256,
  CHECKOUT_PAY_STATE_KEYS: process.env.CHECKOUT_PAY_STATE_KEYS,
  RESERVATION_ACCESS_TOKEN_SECRET: process.env.RESERVATION_ACCESS_TOKEN_SECRET,
  ANALYTICS_WAREHOUSE_SOURCE_TOKEN:
    process.env.ANALYTICS_WAREHOUSE_SOURCE_TOKEN,
  MOBILE_UPDATES_PUBLISH_TOKEN: process.env.MOBILE_UPDATES_PUBLISH_TOKEN,
  MOBILE_MIN_SUPPORTED_VERSION_CODE:
    process.env.MOBILE_MIN_SUPPORTED_VERSION_CODE,
  MOBILE_MIN_SUPPORTED_JS_API_VERSION:
    process.env.MOBILE_MIN_SUPPORTED_JS_API_VERSION,
  MOBILE_UPDATES_SIGNING_PRIVATE_KEY:
    process.env.MOBILE_UPDATES_SIGNING_PRIVATE_KEY,
  NEXI_API_KEY: process.env.NEXI_API_KEY,
  NEXI_API_ORIGIN: process.env.NEXI_API_ORIGIN,
  FIO_RECEIVING_ACCOUNTS: process.env.FIO_RECEIVING_ACCOUNTS,
  NEXI_CHECKOUT_CURRENCY_OVERRIDE: process.env.NEXI_CHECKOUT_CURRENCY_OVERRIDE,
  OPENAI_APPS_CHALLENGE_TOKEN: process.env.OPENAI_APPS_CHALLENGE_TOKEN,
  POSTHOG_SERVICE_NAME: process.env.POSTHOG_SERVICE_NAME,
  POSTHOG_SERVICE_NAMESPACE: process.env.POSTHOG_SERVICE_NAMESPACE,
  POSTHOG_API_KEY: process.env.POSTHOG_API_KEY,
  POSTHOG_API_HOST: process.env.POSTHOG_API_HOST,
  POSTHOG_FEATURE_FLAG_OVERRIDES: process.env.POSTHOG_FEATURE_FLAG_OVERRIDES,
  POSTHOG_INGEST_HOST: process.env.POSTHOG_INGEST_HOST,
  POSTHOG_EMAIL_SECRET_KEY: process.env.POSTHOG_EMAIL_SECRET_KEY,
  POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET:
    process.env.POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET,
  POSTHOG_LOGS_EXPORT: process.env.POSTHOG_LOGS_EXPORT,
  POSTHOG_TRACES_EXPORT: process.env.POSTHOG_TRACES_EXPORT,
  POSTHOG_PERSON_PRIVACY_API_KEY: process.env.POSTHOG_PERSON_PRIVACY_API_KEY,
  POSTHOG_PROJECT_ID: process.env.POSTHOG_PROJECT_ID,
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  VERCEL_AUTOMATION_BYPASS_SECRET: process.env.VERCEL_AUTOMATION_BYPASS_SECRET,
  K_REVISION: process.env.K_REVISION,
  VERCEL_BRANCH_URL: process.env.VERCEL_BRANCH_URL,
  VERCEL_DEPLOYMENT_ID: process.env.VERCEL_DEPLOYMENT_ID,
  // The deployment stage, whichever host sets it.
  VERCEL_ENV: selectDeploymentStageSetting({
    WORKSPACE_DEPLOYMENT_STAGE: process.env.WORKSPACE_DEPLOYMENT_STAGE,
    VERCEL_ENV: vercelHostStage,
  }),
  VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA,
  VERCEL_PROJECT_PRODUCTION_URL: process.env.VERCEL_PROJECT_PRODUCTION_URL,
  VERCEL_URL: process.env.VERCEL_URL,
  WEBMCP_ORIGIN_TRIAL_TOKENS: process.env.WEBMCP_ORIGIN_TRIAL_TOKENS,
  WORKSPACE_DEPLOYMENT_ID: process.env.WORKSPACE_DEPLOYMENT_ID,
  WORKSPACE_DEPLOYMENT_STAGE: process.env.WORKSPACE_DEPLOYMENT_STAGE,
  WORKSPACE_E2E_BASE_URL: process.env.WORKSPACE_E2E_BASE_URL,
  WORKSPACE_LOG_FORMAT: process.env.WORKSPACE_LOG_FORMAT,
  WORKSPACE_LOG_LEVEL: process.env.WORKSPACE_LOG_LEVEL,
  WORKSPACE_PAYMENT_PROVIDER: process.env.WORKSPACE_PAYMENT_PROVIDER,
  WORKSPACE_PUBLIC_ORIGIN: process.env.WORKSPACE_PUBLIC_ORIGIN,
  WORKSPACE_CACHE_INVALIDATORS: process.env.WORKSPACE_CACHE_INVALIDATORS,
  WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN:
    process.env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN,
  WORKSPACE_REVISION_SHA: process.env.WORKSPACE_REVISION_SHA,
  WORKSPACE_RUNTIME_HOST: process.env.WORKSPACE_RUNTIME_HOST,
  WORKSPACE_SCHEDULER_AUDIENCE: process.env.WORKSPACE_SCHEDULER_AUDIENCE,
  WORKSPACE_SCHEDULER_INVOKER_EMAIL:
    process.env.WORKSPACE_SCHEDULER_INVOKER_EMAIL,
  WORKSPACE_SERVICE_ROLE: process.env.WORKSPACE_SERVICE_ROLE,
  WORKSPACE_TASKS_PROJECT_ID: process.env.WORKSPACE_TASKS_PROJECT_ID,
  WORKSPACE_TASKS_AUDIENCE: process.env.WORKSPACE_TASKS_AUDIENCE,
  WORKSPACE_TASKS_INVOKER_EMAIL: process.env.WORKSPACE_TASKS_INVOKER_EMAIL,
  WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER:
    process.env.WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER,
  WORKSPACE_WEBHOOKS_ORIGIN: process.env.WORKSPACE_WEBHOOKS_ORIGIN,
  WORKSPACE_ACCOUNT_TRANSPORT: process.env.WORKSPACE_ACCOUNT_TRANSPORT,
  WORKSPACE_ADMIN_API_TRANSPORT: process.env.WORKSPACE_ADMIN_API_TRANSPORT,
  WORKSPACE_ADMIN_TRANSPORT: process.env.WORKSPACE_ADMIN_TRANSPORT,
  WORKSPACE_AGENT_TOOLS_TRANSPORT: process.env.WORKSPACE_AGENT_TOOLS_TRANSPORT,
  WORKSPACE_API_ORIGIN: process.env.WORKSPACE_API_ORIGIN,
  WORKSPACE_AUTH_TRANSPORT: process.env.WORKSPACE_AUTH_TRANSPORT,
  WORKSPACE_AVATAR_TRANSPORT: process.env.WORKSPACE_AVATAR_TRANSPORT,
  WORKSPACE_CAPABILITIES_TRANSPORT:
    process.env.WORKSPACE_CAPABILITIES_TRANSPORT,
  WORKSPACE_CHECKOUT_TRANSPORT: process.env.WORKSPACE_CHECKOUT_TRANSPORT,
  WORKSPACE_CONTACT_TRANSPORT: process.env.WORKSPACE_CONTACT_TRANSPORT,
  WORKSPACE_CUSTOMER_API_TRANSPORT:
    process.env.WORKSPACE_CUSTOMER_API_TRANSPORT,
  WORKSPACE_EMAIL_PREFERENCES_TRANSPORT:
    process.env.WORKSPACE_EMAIL_PREFERENCES_TRANSPORT,
  WORKSPACE_FRONTEND_SERVICE_ACCOUNT:
    process.env.WORKSPACE_FRONTEND_SERVICE_ACCOUNT,
  WORKSPACE_GALLERY_TRANSPORT: process.env.WORKSPACE_GALLERY_TRANSPORT,
  WORKSPACE_GCP_PROJECT_NUMBER: process.env.WORKSPACE_GCP_PROJECT_NUMBER,
  WORKSPACE_LEGAL_TRANSPORT: process.env.WORKSPACE_LEGAL_TRANSPORT,
  WORKSPACE_MOBILE_TRANSPORT: process.env.WORKSPACE_MOBILE_TRANSPORT,
  WORKSPACE_PASSES_TRANSPORT: process.env.WORKSPACE_PASSES_TRANSPORT,
  WORKSPACE_POST_ORDER_INVOICE_TRANSPORT:
    process.env.WORKSPACE_POST_ORDER_INVOICE_TRANSPORT,
  WORKSPACE_PROTECTED_RESERVATION_READS_TRANSPORT:
    process.env.WORKSPACE_PROTECTED_RESERVATION_READS_TRANSPORT,
  WORKSPACE_REFERRALS_TRANSPORT: process.env.WORKSPACE_REFERRALS_TRANSPORT,
  WORKSPACE_RESERVATION_INVITEES_TRANSPORT:
    process.env.WORKSPACE_RESERVATION_INVITEES_TRANSPORT,
  WORKSPACE_RESERVATION_READS_TRANSPORT:
    process.env.WORKSPACE_RESERVATION_READS_TRANSPORT,
  WORKSPACE_WEB_MCP_TRANSPORT: process.env.WORKSPACE_WEB_MCP_TRANSPORT,
  WORKSPACE_WIF_POOL: process.env.WORKSPACE_WIF_POOL,
  WORKSPACE_WIF_PROVIDER: process.env.WORKSPACE_WIF_PROVIDER,
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME:
    process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  NEXT_PUBLIC_GTM_ID: process.env.NEXT_PUBLIC_GTM_ID,
  NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN:
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
  // The browser's stage, resolved as `client-env.ts` resolves it.
  NEXT_PUBLIC_VERCEL_ENV: selectDeploymentStageSetting({
    WORKSPACE_DEPLOYMENT_STAGE:
      process.env.NEXT_PUBLIC_WORKSPACE_DEPLOYMENT_STAGE,
    VERCEL_ENV: process.env.NEXT_PUBLIC_VERCEL_ENV,
  }),
};

const workspaceEnv = createWorkspaceEnv(runtimeEnv, {
  // Next sets its phase for the whole build, its workers included.
  building: process.env.NEXT_PHASE === "phase-production-build",
});

/** The website's own settings. */
export const env: WebsiteEnv = workspaceEnv;

/**
 * The backend's settings, for backend code that still runs in the website. In
 * production only those `remaining-backend-uses.ts` names are here.
 */
export const backendEnv: BackendEnv = workspaceEnv;

/**
 * Secrets no website code reads, which the Secrets page lists while a
 * deployment still holds them. So startup doesn't check them either;
 * `drizzle.config.ts` checks the unpooled URL itself when it migrates.
 */
const unreadSecrets = {
  CHECKOUT_RETURN_STATE_TOKEN_SECRET:
    process.env.CHECKOUT_RETURN_STATE_TOKEN_SECRET,
  CRON_SECRET: process.env.CRON_SECRET,
  DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED,
};

/**
 * A setting as this deployment holds it, whether or not the website needs it.
 * Only the Secrets page asks; other code reads `env` or `backendEnv`.
 */
export const readConfiguredSetting = (
  name: keyof WorkspaceRuntimeEnv | keyof typeof unreadSecrets
): string | undefined => ({ ...runtimeEnv, ...unreadSecrets })[name];
