import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { withLogsOnStderr } from "../src/command-line";
import {
  decodeWorkspaceStackConfig,
  serializeWorkspaceStackConfig,
} from "../src/config/stack-config";

export const productionProjectId = "deskohub-workspace-production";

const account = (name: string) =>
  [`workspace-${name}`, `${productionProjectId}.iam.gserviceaccount.com`].join(
    "@"
  );

/**
 * The services that run backend work against the database: the API and both
 * workers, whose queue and schedule handlers read the same store, send the
 * same email and sign the same reservation access links.
 */
const backendWorkloads = ["api", "tasks-worker", "scheduler-worker"] as const;

class CapabilitySigningReferenceMissing extends Data.TaggedError(
  "CapabilitySigningReferenceMissing"
)<Record<never, never>> {}

interface ProductionInputs {
  readonly stateBucket: string;
  readonly databaseVersion: string;
  readonly authVersion: string;
  readonly reviewAccountCredentialsVersion?: string | undefined;
  readonly emailApiKeyVersion?: string | undefined;
  readonly cacheInvalidationEnabled?: boolean | undefined;
  readonly capabilitiesTransport?: string | undefined;
  readonly reservationAccessVersion?: string | undefined;
  readonly alertChannels: readonly string[];
  readonly posthogOtlp?: {
    readonly ingestHost: string;
    readonly projectToken: string;
  };
}

export const productionStackConfig = Effect.fn("ProductionStackConfig.build")(
  function* (inputs: ProductionInputs) {
    if (
      inputs.capabilitiesTransport === "rpc" &&
      !inputs.reservationAccessVersion
    ) {
      return yield* new CapabilitySigningReferenceMissing();
    }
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
          consumers: ["api"],
        },
      ],
      capacity: {
        apiMaxInstances: 5,
        workerMaxInstances: 1,
        queueMaxConcurrentDispatches: 1,
        queueMaxDispatchesPerSecond: 1,
      },
      schedulesEnabled: false,
      alertNotificationChannels: inputs.alertChannels,
    };
    const backendConfig = inputs.cacheInvalidationEnabled
      ? {
          ...config,
          cacheInvalidationFrontendOrigin: "https://workspace.deskohub.cz",
        }
      : config;
    const input =
      inputs.posthogOtlp === undefined
        ? backendConfig
        : { ...backendConfig, posthogOtlp: inputs.posthogOtlp };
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

if (import.meta.main) {
  const ingestHost = process.env.POSTHOG_INGEST_HOST || undefined;
  const projectToken =
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN || undefined;
  const posthog =
    ingestHost === undefined && projectToken === undefined
      ? {}
      : {
          posthogOtlp: {
            ingestHost: required("POSTHOG_INGEST_HOST"),
            projectToken: required("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN"),
          },
        };
  const reservationAccessVersion =
    process.env.GCP_PRODUCTION_RESERVATION_ACCESS_TOKEN_SECRET_VERSION;
  const config = productionStackConfig({
    cacheInvalidationEnabled:
      process.env.WORKSPACE_CACHE_INVALIDATION_ENABLED === "true",
    reservationAccessVersion,
    capabilitiesTransport: process.env.WORKSPACE_CAPABILITIES_TRANSPORT,
    stateBucket: required("GCP_PRODUCTION_STATE_BUCKET"),
    databaseVersion: required("GCP_PRODUCTION_DATABASE_URL_VERSION"),
    authVersion: required("GCP_PRODUCTION_AUTH_SIGNING_KEYS_VERSION"),
    emailApiKeyVersion: process.env.GCP_PRODUCTION_EMAIL_CREDENTIAL_VERSION,
    reviewAccountCredentialsVersion:
      process.env.GCP_PRODUCTION_REVIEW_ACCOUNT_CREDENTIALS_VERSION,
    alertChannels: required("GCP_PRODUCTION_ALERT_CHANNELS")
      .split(",")
      .map((channel) => channel.trim()),
    ...posthog,
  });
  process.stdout.write(
    `${await Effect.runPromise(withLogsOnStderr(config))}\n`
  );
}
