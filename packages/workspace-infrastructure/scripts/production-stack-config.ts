import * as Effect from "effect/Effect";
import { withLogsOnStderr } from "../src/command-line";
import {
  missingProductionSettings,
  productionBackendSettings,
} from "../src/config/production-backend-settings";
import {
  type BackendPlainEnvironment,
  decodeWorkspaceStackConfig,
  serializeWorkspaceStackConfig,
} from "../src/config/stack-config";

export const productionProjectId = "deskohub-workspace-production";

const account = (name: string) =>
  [`workspace-${name}`, `${productionProjectId}.iam.gserviceaccount.com`].join(
    "@"
  );

/**
 * The services that run backend work against the database: the API, both
 * workers and the webhooks service, whose queue, schedule and provider
 * handlers read the same store, send the same email and sign the same
 * reservation access links.
 */
const backendWorkloads = [
  "api",
  "tasks-worker",
  "scheduler-worker",
  "webhooks",
] as const;

/**
 * Secrets bound at the version the deploy job pins. The stack config binds
 * the ones it is given; `productionBackendSettings` says which ones a
 * release can't go without. A version that is not a positive integer fails
 * the build.
 */
const versionedSecrets = [
  {
    environmentVariable: "FIO_RECEIVING_ACCOUNTS",
    secretId: "workspace-fio-receiving-accounts",
    // The API reaches the fio accounts through the checkout payment RPCs.
    consumers: ["api", "tasks-worker"],
  },
  {
    environmentVariable: "CHECKOUT_PAY_STATE_KEYS",
    secretId: "workspace-checkout-pay-state-keys",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "CLOUDINARY_API_KEY",
    secretId: "workspace-cloudinary-api-key",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "CLOUDINARY_API_SECRET",
    secretId: "workspace-cloudinary-api-secret",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "DOTYPOS_CLIENT_SECRET",
    secretId: "workspace-dotypos-client-secret",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "DOTYPOS_REFRESH_TOKEN",
    secretId: "workspace-dotypos-refresh-token",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "GOOGLE_CLIENT_SECRET",
    secretId: "workspace-google-client-secret",
    // Only the API serves Better Auth, which signs customers in with Google.
    consumers: ["api"],
  },
  {
    environmentVariable: "IGLOOHOME_CLIENT_SECRET",
    secretId: "workspace-igloohome-client-secret",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "GOOGLE_CALENDAR_PRIVATE_KEY",
    secretId: "workspace-google-calendar-private-key",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "NEXI_API_KEY",
    secretId: "workspace-nexi-api-key",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "POSTHOG_EMAIL_SECRET_KEY",
    secretId: "workspace-posthog-email-secret-key",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "RESEND_WEBHOOK_SECRET",
    secretId: "workspace-resend-webhook-secret",
    // The API verifies forwarded deliveries; the webhooks service verifies
    // Resend's own calls.
    consumers: ["api", "webhooks"],
  },
  {
    environmentVariable: "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
    secretId: "workspace-posthog-email-webhook-signing-secret",
    // The API verifies forwarded deliveries; the webhooks service verifies
    // PostHog's own calls.
    consumers: ["api", "webhooks"],
  },
  {
    environmentVariable: "POSTHOG_API_KEY",
    secretId: "workspace-posthog-api-key",
    consumers: backendWorkloads,
  },
  {
    environmentVariable: "POSTHOG_PERSON_PRIVACY_API_KEY",
    secretId: "workspace-posthog-person-privacy-api-key",
    // It can delete persons, so only the worker that does so holds it.
    consumers: ["scheduler-worker"],
  },
  {
    environmentVariable: "MOBILE_UPDATES_SIGNING_PRIVATE_KEY",
    secretId: "workspace-mobile-updates-signing-private-key",
    // Only the API serves the mobile update RPCs.
    consumers: ["api"],
  },
  {
    environmentVariable: "MOBILE_UPDATES_PUBLISH_TOKEN",
    secretId: "workspace-mobile-updates-publish-token",
    consumers: ["api"],
  },
  {
    environmentVariable: "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
    secretId: "workspace-analytics-warehouse-source-token",
    // The API serves the source RPC; the webhooks service serves the
    // warehouse's direct pull.
    consumers: ["api", "webhooks"],
  },
  {
    environmentVariable: "DOTYPOS_RESERVATION_WEBHOOK_SECRET",
    secretId: "workspace-dotypos-reservation-webhook-secret",
    // Only the webhooks service receives Dotypos reservation notifications.
    consumers: ["webhooks"],
  },
] as const;

type OptionalSecret = (typeof versionedSecrets)[number]["environmentVariable"];

/**
 * Plain settings read from the deploy job's environment. The active
 * accounting snapshot key ID comes with its secret, never on its own.
 */
type BackendPlainInputs = Partial<
  Record<
    Exclude<
      keyof BackendPlainEnvironment,
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID"
    >,
    string
  >
>;

const backendPlainVariables = [
  "DOTYPOS_API_TIMEOUT",
  "DOTYPOS_API_URL",
  "DOTYPOS_BRANCH_ID",
  "DOTYPOS_CLIENT_ID",
  "DOTYPOS_CLOUD_ID",
  "DOTYPOS_EMPLOYEE_ID",
  "EMAIL_CAMPAIGN_ADMIN_INBOX",
  "EMAIL_CAMPAIGN_FROM",
  "EMAIL_CAMPAIGN_REPLY_TO",
  "GOOGLE_CALENDAR_SALES_ID",
  "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
  "GOOGLE_CLIENT_ID",
  "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
  "IGLOOHOME_API_TIMEOUT",
  "IGLOOHOME_API_URL",
  "IGLOOHOME_AUTH_URL",
  "IGLOOHOME_CLIENT_ID",
  "NEXI_API_ORIGIN",
  "NEXI_CHECKOUT_CURRENCY_OVERRIDE",
  "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
  "POSTHOG_API_HOST",
  "POSTHOG_PROJECT_ID",
  "WORKSPACE_PAYMENT_PROVIDER",
] as const satisfies ReadonlyArray<keyof BackendPlainInputs>;

/**
 * The accounting snapshot key's environment name carries its ID, so a
 * rotation binds a new variable from a new secret.
 */
const accountingSnapshotKeySecretId = (keyId: string) =>
  `workspace-accounting-document-snapshot-key-${keyId.toLowerCase().replaceAll("_", "-")}`;

interface ProductionInputs {
  readonly stateBucket: string;
  readonly databaseVersion: string;
  readonly authVersion: string;
  readonly reviewAccountCredentialsVersion?: string | undefined;
  readonly emailApiKeyVersion?: string | undefined;
  readonly cacheInvalidationEnabled?: boolean | undefined;
  /** The hostname mapped to the webhooks service; unset maps none. */
  readonly webhooksCustomDomain?: string | undefined;
  /** The origin providers call, once it serves TLS; unset advertises none. */
  readonly webhooksOrigin?: string | undefined;
  readonly reservationAccessVersion?: string | undefined;
  readonly optionalSecretVersions?: Partial<Record<OptionalSecret, string>>;
  readonly accountingSnapshotKey?: {
    readonly keyId: string;
    readonly version: string;
  };
  readonly backendEnvironment?: BackendPlainInputs;
  readonly alertChannels: readonly string[];
  readonly posthogOtlp?: {
    readonly ingestHost: string;
    readonly projectToken: string;
  };
}

export const productionStackConfig = Effect.fn("ProductionStackConfig.build")(
  function* (inputs: ProductionInputs) {
    const accountingKey = inputs.accountingSnapshotKey;
    const config = {
      stage: "production",
      projectId: productionProjectId,
      projectNumber: "967395433381",
      region: "europe-west1",
      stateBucket: inputs.stateBucket,
      mobileUpdatesBucket: `${productionProjectId}-mobile-updates`,
      serviceAccounts: {
        deployer: account("deployer"),
        apiRuntime: account("api"),
        frontendInvoker: account("frontend"),
        tasksWorkerRuntime: account("tasks-worker"),
        schedulerWorkerRuntime: account("scheduler-worker"),
        webhooksRuntime: account("webhooks"),
        tasksInvoker: account("tasks-invoker"),
        schedulerInvoker: account("scheduler-invoker"),
        mobileUpdatesPublisher: account("mobile-publisher"),
      },
      secrets: [
        ...(inputs.reviewAccountCredentialsVersion
          ? [
              {
                environmentVariable: "REVIEW_ACCOUNT_CREDENTIALS",
                secretId: "workspace-review-account-credentials",
                version: inputs.reviewAccountCredentialsVersion,
                consumers: ["api"],
              },
            ]
          : []),
        ...(inputs.emailApiKeyVersion
          ? [
              {
                environmentVariable: "EMAIL_API_KEY",
                secretId: "workspace-email-api-key",
                version: inputs.emailApiKeyVersion,
                consumers: backendWorkloads,
              },
            ]
          : []),
        ...(inputs.reservationAccessVersion
          ? [
              {
                environmentVariable: "RESERVATION_ACCESS_TOKEN_SECRET",
                secretId: "workspace-reservation-access-token-secret",
                version: inputs.reservationAccessVersion,
                consumers: backendWorkloads,
              },
            ]
          : []),
        ...versionedSecrets.flatMap(
          ({ environmentVariable, secretId, consumers }) => {
            const version =
              inputs.optionalSecretVersions?.[environmentVariable];
            return version
              ? [{ environmentVariable, secretId, version, consumers }]
              : [];
          }
        ),
        ...(accountingKey
          ? [
              {
                environmentVariable: `ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_${accountingKey.keyId}`,
                secretId: accountingSnapshotKeySecretId(accountingKey.keyId),
                version: accountingKey.version,
                consumers: backendWorkloads,
              },
            ]
          : []),
        {
          environmentVariable: "DATABASE_URL",
          secretId: "workspace-database-url",
          version: inputs.databaseVersion,
          consumers: backendWorkloads,
        },
        {
          environmentVariable: "BETTER_AUTH_SECRETS",
          secretId: "workspace-better-auth-secrets",
          version: inputs.authVersion,
          // Campaign signing in both workers reads these keys too.
          consumers: backendWorkloads,
        },
      ],
      capacity: {
        apiMaxInstances: 5,
        workerMaxInstances: 1,
        webhooksMaxInstances: 3,
        queueMaxConcurrentDispatches: 1,
        queueMaxDispatchesPerSecond: 1,
      },
      schedulesEnabled: true,
      alertNotificationChannels: inputs.alertChannels,
    };
    const invalidationConfig = inputs.cacheInvalidationEnabled
      ? {
          ...config,
          cacheInvalidationFrontendOrigin: "https://workspace.deskohub.cz",
        }
      : config;
    const mappedConfig = inputs.webhooksCustomDomain
      ? {
          ...invalidationConfig,
          webhooksCustomDomain: inputs.webhooksCustomDomain,
        }
      : invalidationConfig;
    const backendConfig = inputs.webhooksOrigin
      ? { ...mappedConfig, webhooksOrigin: inputs.webhooksOrigin }
      : mappedConfig;
    const backendEnvironment =
      accountingKey === undefined
        ? { ...inputs.backendEnvironment }
        : {
            ...inputs.backendEnvironment,
            ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: accountingKey.keyId,
          };
    const environmentConfig =
      Object.keys(backendEnvironment).length === 0
        ? backendConfig
        : { ...backendConfig, backendEnvironment };
    const input =
      inputs.posthogOtlp === undefined
        ? environmentConfig
        : { ...environmentConfig, posthogOtlp: inputs.posthogOtlp };
    const decoded = yield* decodeWorkspaceStackConfig(input);
    return serializeWorkspaceStackConfig(decoded);
  }
);

const required = (name: string) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
};

/** The pinned version the deploy job supplies for a secret, if any. */
const secretVersion = (environmentVariable: string) => {
  const setting = productionBackendSettings[environmentVariable];
  return setting?.from === "deploy"
    ? process.env[setting.variable] || undefined
    : undefined;
};

if (import.meta.main) {
  // Every job that touches production builds this config first, so a missing
  // setting stops the release before anything is deployed.
  const missing = missingProductionSettings(process.env);
  if (missing.length > 0) {
    for (const problem of missing) {
      console.error(`::error title=Missing backend setting::${problem}`);
    }
    process.exit(1);
  }
  const config = productionStackConfig({
    cacheInvalidationEnabled:
      process.env.WORKSPACE_CACHE_INVALIDATION_ENABLED === "true",
    reservationAccessVersion: secretVersion("RESERVATION_ACCESS_TOKEN_SECRET"),
    webhooksCustomDomain:
      process.env.WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN || undefined,
    webhooksOrigin: required("WORKSPACE_WEBHOOKS_ORIGIN"),
    stateBucket: required("GCP_PRODUCTION_STATE_BUCKET"),
    databaseVersion: required("GCP_PRODUCTION_DATABASE_URL_VERSION"),
    authVersion: required("GCP_PRODUCTION_AUTH_SIGNING_KEYS_VERSION"),
    emailApiKeyVersion: secretVersion("EMAIL_API_KEY"),
    reviewAccountCredentialsVersion: secretVersion(
      "REVIEW_ACCOUNT_CREDENTIALS"
    ),
    optionalSecretVersions: Object.fromEntries(
      versionedSecrets.flatMap(({ environmentVariable }) => {
        const version = secretVersion(environmentVariable);
        return version ? [[environmentVariable, version]] : [];
      })
    ),
    accountingSnapshotKey: {
      keyId: required("ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID"),
      version: required(
        "GCP_PRODUCTION_ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_VERSION"
      ),
    },
    backendEnvironment: Object.fromEntries(
      backendPlainVariables.flatMap((name) => {
        const value = process.env[name];
        return value ? [[name, value]] : [];
      })
    ),
    alertChannels: required("GCP_PRODUCTION_ALERT_CHANNELS")
      .split(",")
      .map((channel) => channel.trim()),
    posthogOtlp: {
      ingestHost: required("POSTHOG_INGEST_HOST"),
      projectToken: required("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN"),
    },
  });
  process.stdout.write(
    `${await Effect.runPromise(withLogsOnStderr(config))}\n`
  );
}
