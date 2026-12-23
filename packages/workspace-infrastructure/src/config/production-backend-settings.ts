/**
 * How the production release handles one setting the backend reads.
 *
 * - `deploy`: the deploy job supplies it from `variable`, a variable of the
 *   `workspace-gcp-production` GitHub environment. For a secret that is the
 *   pinned Secret Manager version, never the value. `without` says what
 *   production loses when it is missing. A release stops on a missing one
 *   unless it is `optional`; an optional one still has to come with the
 *   setting `pairedWith` names.
 * - `stack`: the stack sets it on the services that read it.
 * - `image`: the Dockerfile sets it.
 * - `cloud-run`: Cloud Run sets it.
 * - `absent`: production deliberately leaves it unset, for `reason`.
 */
type BackendSetting =
  | {
      readonly from: "deploy";
      readonly variable: string;
      readonly without: string;
      readonly optional?: true;
      readonly pairedWith?: string;
    }
  | { readonly from: "stack" | "image" | "cloud-run" }
  | { readonly from: "absent"; readonly reason: string };

const stack = { from: "stack" } as const;
const image = { from: "image" } as const;
const cloudRun = { from: "cloud-run" } as const;

const required = (variable: string, without: string) =>
  ({ from: "deploy", variable, without }) as const;
const optional = (variable: string, without: string, pairedWith?: string) =>
  ({
    from: "deploy",
    variable,
    without,
    optional: true,
    ...(pairedWith && { pairedWith }),
  }) as const;
const absent = (reason: string) => ({ from: "absent", reason }) as const;

const vercelOnly = absent("Only Vercel sets it.");
const previewOnly = absent("Only preview services carry it.");
const identityOnly = absent(
  "Cloud Run's revision name identifies the rollout instead."
);

/**
 * Every setting the backend reads and how production supplies it.
 * `production-settings.test.ts` in the Workspace API compares this list with
 * the reads in the code the image runs, so a new read fails there until it
 * is classified here. The accounting snapshot key's name ends in its key ID.
 */
export const productionBackendSettings: Readonly<
  Record<string, BackendSetting>
> = {
  // Database, sign-in and signed links.
  DATABASE_URL: required(
    "GCP_PRODUCTION_DATABASE_URL_VERSION",
    "the backend cannot reach its database"
  ),
  BETTER_AUTH_SECRETS: required(
    "GCP_PRODUCTION_AUTH_SIGNING_KEYS_VERSION",
    "nobody can sign in and campaign links cannot be signed"
  ),
  RESERVATION_ACCESS_TOKEN_SECRET: required(
    "GCP_PRODUCTION_RESERVATION_ACCESS_TOKEN_SECRET_VERSION",
    "emailed reservation links cannot be made or opened"
  ),
  GOOGLE_CLIENT_ID: optional(
    "GOOGLE_CLIENT_ID",
    "Google sign-in is off, and with only one of the pair all sign-in fails",
    "GOOGLE_CLIENT_SECRET"
  ),
  GOOGLE_CLIENT_SECRET: optional(
    "GCP_PRODUCTION_GOOGLE_CLIENT_SECRET_VERSION",
    "Google sign-in is off, and with only one of the pair all sign-in fails",
    "GOOGLE_CLIENT_ID"
  ),
  REVIEW_ACCOUNT_CREDENTIALS: optional(
    "GCP_PRODUCTION_REVIEW_ACCOUNT_CREDENTIALS_VERSION",
    "app store reviewers have no password sign-in"
  ),

  // Payments and accounting.
  CHECKOUT_PAY_STATE_KEYS: required(
    "GCP_PRODUCTION_CHECKOUT_PAY_STATE_KEYS_VERSION",
    "checkout cannot open or resume a payment"
  ),
  NEXI_API_KEY: required(
    "GCP_PRODUCTION_NEXI_API_KEY_VERSION",
    "card payments and refunds fail"
  ),
  NEXI_API_ORIGIN: required(
    "NEXI_API_ORIGIN",
    "card payments and refunds fail"
  ),
  NEXI_CHECKOUT_CURRENCY_OVERRIDE: optional(
    "NEXI_CHECKOUT_CURRENCY_OVERRIDE",
    "nothing changes: only the Nexi sandbox uses it"
  ),
  WORKSPACE_PAYMENT_PROVIDER: optional(
    "WORKSPACE_PAYMENT_PROVIDER",
    "nothing changes: the default is Nexi"
  ),
  WORKSPACE_WEBHOOKS_ORIGIN: required(
    "WORKSPACE_WEBHOOKS_ORIGIN",
    "Nexi is not told where to report payments"
  ),
  FIO_RECEIVING_ACCOUNTS: required(
    "GCP_PRODUCTION_FIO_RECEIVING_ACCOUNTS_VERSION",
    "bank transfers cannot be offered or matched"
  ),
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: required(
    "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    "invoices cannot be issued"
  ),
  "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_*": required(
    "GCP_PRODUCTION_ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_VERSION",
    "invoices cannot be issued or read"
  ),

  // Dotypos reservations and customers.
  DOTYPOS_API_URL: required("DOTYPOS_API_URL", "reservations fail"),
  DOTYPOS_BRANCH_ID: required("DOTYPOS_BRANCH_ID", "reservations fail"),
  DOTYPOS_CLIENT_ID: required("DOTYPOS_CLIENT_ID", "reservations fail"),
  DOTYPOS_CLIENT_SECRET: required(
    "GCP_PRODUCTION_DOTYPOS_CLIENT_SECRET_VERSION",
    "reservations fail"
  ),
  DOTYPOS_CLOUD_ID: required("DOTYPOS_CLOUD_ID", "reservations fail"),
  DOTYPOS_EMPLOYEE_ID: required("DOTYPOS_EMPLOYEE_ID", "reservations fail"),
  DOTYPOS_REFRESH_TOKEN: required(
    "GCP_PRODUCTION_DOTYPOS_REFRESH_TOKEN_VERSION",
    "reservations fail"
  ),
  DOTYPOS_API_TIMEOUT: optional(
    "DOTYPOS_API_TIMEOUT",
    "the code's default time limit applies"
  ),
  DOTYPOS_RESERVATION_WEBHOOK_SECRET: required(
    "GCP_PRODUCTION_DOTYPOS_RESERVATION_WEBHOOK_SECRET_VERSION",
    "reservation changes made in Dotypos do not reach door access"
  ),

  // Door access.
  IGLOOHOME_CLIENT_ID: required(
    "IGLOOHOME_CLIENT_ID",
    "door PINs cannot be issued"
  ),
  IGLOOHOME_CLIENT_SECRET: required(
    "GCP_PRODUCTION_IGLOOHOME_CLIENT_SECRET_VERSION",
    "door PINs cannot be issued"
  ),
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: required(
    "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
    "door PINs cannot be issued"
  ),
  IGLOOHOME_API_TIMEOUT: optional(
    "IGLOOHOME_API_TIMEOUT",
    "the code's default time limit applies"
  ),
  IGLOOHOME_API_URL: optional(
    "IGLOOHOME_API_URL",
    "the code's default Igloohome address applies"
  ),
  IGLOOHOME_AUTH_URL: optional(
    "IGLOOHOME_AUTH_URL",
    "the code's default Igloohome address applies"
  ),

  // Opening hours, closures and sales.
  GOOGLE_CALENDAR_PRIVATE_KEY: required(
    "GCP_PRODUCTION_GOOGLE_CALENDAR_PRIVATE_KEY_VERSION",
    "closures and sales cannot be read"
  ),
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: required(
    "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL",
    "closures and sales cannot be read"
  ),
  GOOGLE_CALENDAR_SALES_ID: required(
    "GOOGLE_CALENDAR_SALES_ID",
    "sales cannot be read"
  ),
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: required(
    "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
    "closures cannot be read"
  ),

  // Email.
  EMAIL_API_KEY: required(
    "GCP_PRODUCTION_EMAIL_CREDENTIAL_VERSION",
    "every email is only logged, never sent"
  ),
  RESEND_WEBHOOK_SECRET: required(
    "GCP_PRODUCTION_RESEND_WEBHOOK_SECRET_VERSION",
    "email delivery reports are refused"
  ),
  EMAIL_CAMPAIGN_ADMIN_INBOX: required(
    "EMAIL_CAMPAIGN_ADMIN_INBOX",
    "campaign email cannot be sent"
  ),
  EMAIL_CAMPAIGN_FROM: required(
    "EMAIL_CAMPAIGN_FROM",
    "campaign email cannot be sent"
  ),
  EMAIL_CAMPAIGN_REPLY_TO: required(
    "EMAIL_CAMPAIGN_REPLY_TO",
    "campaign email cannot be sent"
  ),
  POSTHOG_EMAIL_SECRET_KEY: optional(
    "GCP_PRODUCTION_POSTHOG_EMAIL_SECRET_KEY_VERSION",
    "campaign email goes through Resend alone"
  ),
  POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: optional(
    "GCP_PRODUCTION_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION",
    "campaign delivery status waits for the 15-minute poll"
  ),
  RESEND_API_KEY: absent("EMAIL_API_KEY always supplies the Resend key."),

  // Photos and mobile app updates.
  CLOUDINARY_API_KEY: required(
    "GCP_PRODUCTION_CLOUDINARY_API_KEY_VERSION",
    "photos and avatars fail to load"
  ),
  CLOUDINARY_API_SECRET: required(
    "GCP_PRODUCTION_CLOUDINARY_API_SECRET_VERSION",
    "photos and avatars fail to load"
  ),
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: required(
    "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
    "photos and avatars fail to load"
  ),
  MOBILE_UPDATES_PUBLISH_TOKEN: required(
    "GCP_PRODUCTION_MOBILE_UPDATES_PUBLISH_TOKEN_VERSION",
    "mobile app updates cannot be published"
  ),
  MOBILE_UPDATES_SIGNING_PRIVATE_KEY: required(
    "GCP_PRODUCTION_MOBILE_UPDATES_SIGNING_PRIVATE_KEY_VERSION",
    "phones do not receive mobile app updates"
  ),

  // Analytics, feature flags and telemetry.
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: required(
    "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN",
    "backend events, logs and traces are lost"
  ),
  POSTHOG_INGEST_HOST: required(
    "POSTHOG_INGEST_HOST",
    "backend events, logs and traces are lost"
  ),
  POSTHOG_API_KEY: required(
    "GCP_PRODUCTION_POSTHOG_API_KEY_VERSION",
    "feature flags and reservation history cannot be read"
  ),
  POSTHOG_API_HOST: required(
    "POSTHOG_API_HOST",
    "feature flags and reservation history cannot be read"
  ),
  POSTHOG_PROJECT_ID: required(
    "POSTHOG_PROJECT_ID",
    "feature flags and reservation history cannot be read"
  ),
  ANALYTICS_WAREHOUSE_SOURCE_TOKEN: required(
    "GCP_PRODUCTION_ANALYTICS_WAREHOUSE_SOURCE_TOKEN_VERSION",
    "the analytics warehouse cannot pull customers"
  ),
  POSTHOG_LOGS_EXPORT: stack,
  POSTHOG_TRACES_EXPORT: stack,
  POSTHOG_SERVICE_NAME: absent("The code's default names the service."),
  POSTHOG_SERVICE_NAMESPACE: absent("The code's default names the namespace."),
  POSTHOG_FEATURE_FLAG_OVERRIDES: absent("Production refuses overrides."),
  POSTHOG_PERSON_PRIVACY_API_KEY: absent(
    "The website deletes PostHog persons, so the backend holds no key for it."
  ),
  WORKSPACE_LOG_LEVEL: stack,
  WORKSPACE_LOG_FORMAT: absent("The code's default suits Cloud Logging."),

  // The deployment itself.
  WORKSPACE_DEPLOYMENT_STAGE: stack,
  WORKSPACE_PUBLIC_ORIGIN: stack,
  WORKSPACE_SERVICE_ROLE: stack,
  WORKSPACE_SCHEDULER_AUDIENCE: stack,
  WORKSPACE_SCHEDULER_INVOKER_EMAIL: stack,
  WORKSPACE_TASKS_AUDIENCE: stack,
  WORKSPACE_TASKS_INVOKER_EMAIL: stack,
  WORKSPACE_TASKS_LOCATION: stack,
  WORKSPACE_TASKS_PROJECT_ID: stack,
  // The variable is a switch: `true` supplies the setting, and any other
  // value turns cache invalidation off on purpose.
  WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: required(
    "WORKSPACE_CACHE_INVALIDATION_ENABLED",
    "the website keeps serving stale pages after a change"
  ),
  NODE_ENV: image,
  PORT: image,
  WORKSPACE_RUNTIME_HOST: image,
  K_REVISION: cloudRun,
  K_SERVICE: cloudRun,
  WORKSPACE_DEPLOYMENT_ID: identityOnly,
  WORKSPACE_REVISION_SHA: identityOnly,
  WORKSPACE_LOCAL_API_SECRET: absent("Only the local development API uses it."),

  // Other hosts.
  VERCEL_AUTOMATION_BYPASS_SECRET: vercelOnly,
  VERCEL_DEPLOYMENT_ID: vercelOnly,
  VERCEL_ENV: vercelOnly,
  VERCEL_GIT_COMMIT_SHA: vercelOnly,
  VERCEL_PROJECT_PRODUCTION_URL: vercelOnly,
  VERCEL_URL: vercelOnly,
  WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: previewOnly,
  WORKSPACE_CACHE_INVALIDATION_TASKS_QUEUE_ID: previewOnly,
  WORKSPACE_LATE_PAYMENT_RECOVERY_TASKS_QUEUE_ID: previewOnly,
  WORKSPACE_PAID_FULFILLMENT_TASKS_QUEUE_ID: previewOnly,
  WORKSPACE_PREVIEW_BRANCH_TAG: previewOnly,
  WORKSPACE_PREVIEW_COMMIT_SHA: previewOnly,
  WORKSPACE_PREVIEW_DATABASE_ENDPOINT: previewOnly,
  WORKSPACE_PREVIEW_DEPLOYMENT_ID: previewOnly,
  WORKSPACE_PREVIEW_NEON_BRANCH_ID: previewOnly,
  WORKSPACE_PREVIEW_WORKER_ORIGIN: previewOnly,
  WORKSPACE_RESERVATION_HOLD_CLEANUP_TASKS_QUEUE_ID: previewOnly,
};

/**
 * One line for each setting the deploy job's environment fails to supply,
 * naming the setting, the variable to set and what breaks. It carries no
 * values. An unset GitHub variable arrives as an empty string.
 */
export const missingProductionSettings = (
  environment: Readonly<Record<string, string | undefined>>
): ReadonlyArray<string> => {
  const supplied = (name: string) => {
    const setting = productionBackendSettings[name];
    return setting?.from === "deploy" && Boolean(environment[setting.variable]);
  };
  return Object.entries(productionBackendSettings).flatMap(
    ([name, setting]) => {
      if (setting.from !== "deploy" || supplied(name)) return [];
      if (
        setting.optional &&
        !(setting.pairedWith && supplied(setting.pairedWith))
      ) {
        return [];
      }
      return [
        `${name} is missing. Set ${setting.variable} in the workspace-gcp-production GitHub environment. Without it: ${setting.without}.`,
      ];
    }
  );
};
