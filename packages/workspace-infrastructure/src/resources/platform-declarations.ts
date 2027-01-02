import type { RepositoryProps } from "@alchemy.run/gcp/ArtifactRegistry";
import type { MemberProps } from "@alchemy.run/gcp/IAM";
import type { MetricProps } from "@alchemy.run/gcp/Logging";
import type { AlertPolicyProps } from "@alchemy.run/gcp/Monitoring";
import type { BucketProps } from "@alchemy.run/gcp/Storage";
import type {
  WorkspaceStackConfig,
  WorkspaceWorkload,
} from "../config/stack-config";
import {
  secretResourceName,
  workloadRuntimeServiceAccount,
  workloadServiceIds,
  workspaceArtifactRepositoryId,
  workspaceImagePinTagPrefix,
  workspaceLabels,
} from "./workload-names";

/**
 * Workspace deploys by digest. Cleanup deletes every image older than 14
 * days, tagged or not, except the 10 newest and every image the release
 * flow pinned for a rollback (`pinReleaseImages`); a KEEP policy wins over
 * DELETE. Tags stay mutable so the release flow can delete a stale pin.
 */
export const artifactRepositoryProps = (
  config: WorkspaceStackConfig
): RepositoryProps => ({
  repositoryId: workspaceArtifactRepositoryId,
  location: config.region,
  format: "DOCKER",
  description: "Workspace container images, deployed by digest.",
  labels: workspaceLabels(config),
  dockerConfig: { immutableTags: false },
  cleanupPolicyDryRun: false,
  cleanupPolicies: {
    "keep-pinned": {
      action: "KEEP",
      condition: {
        tagState: "TAGGED",
        tagPrefixes: [workspaceImagePinTagPrefix],
      },
    },
    "keep-recent": { action: "KEEP", mostRecentVersions: { keepCount: 10 } },
    "delete-old": {
      action: "DELETE",
      condition: { tagState: "ANY", olderThan: "1209600s" },
    },
  },
});

/**
 * Mobile update assets. Versioned, uniform access, never force-destroyed
 * outside the sandbox, and written create-only by the mobile publisher
 * (`mobileUpdatesPublisherGrant`). A locked retention policy is deferred:
 * beta.87 `Storage.Bucket` exposes no retention props.
 */
export const mobileUpdatesBucketProps = (
  config: WorkspaceStackConfig
): BucketProps => ({
  bucketName: config.mobileUpdatesBucket,
  location: config.region.toUpperCase(),
  storageClass: "STANDARD",
  versioning: true,
  uniformBucketLevelAccess: true,
  forceDestroy: config.stage === "sandbox",
  labels: workspaceLabels(config),
});

/**
 * The mobile publisher may only create objects: replacing an issued object
 * name needs `storage.objects.delete`, which `objectCreator` lacks, so live
 * bytes at a published name never change.
 */
export const mobileUpdatesPublisherGrant = (
  config: WorkspaceStackConfig
): { readonly id: string; readonly props: MemberProps } => ({
  id: "MobileUpdatesPublisher",
  props: {
    kind: "storage.bucket",
    name: config.mobileUpdatesBucket,
    role: "roles/storage.objectCreator",
    member: `serviceAccount:${config.serviceAccounts.mobileUpdatesPublisher}`,
  },
});

/**
 * The mobile publisher may read an object it was refused to create: after
 * `ifGenerationMatch=0` answers HTTP 412, publishing verifies the existing
 * object instead of overwriting it. `legacyObjectReader` grants only
 * `storage.objects.get`, so the publisher still cannot list, delete or
 * replace objects.
 */
export const mobileUpdatesPublisherReadGrant = (
  config: WorkspaceStackConfig
): { readonly id: string; readonly props: MemberProps } => ({
  id: "MobileUpdatesPublisherRead",
  props: {
    kind: "storage.bucket",
    name: config.mobileUpdatesBucket,
    role: "roles/storage.legacyObjectReader",
    member: `serviceAccount:${config.serviceAccounts.mobileUpdatesPublisher}`,
  },
});

const serviceResourceName = (
  config: WorkspaceStackConfig,
  workload: WorkspaceWorkload
) =>
  `projects/${config.projectId}/locations/${config.region}/services/${workloadServiceIds[workload]}`;

/** The services callers reach through `roles/run.invoker`. */
export type InvokerGatedWorkload = Exclude<WorkspaceWorkload, "webhooks">;

export interface ServiceInvokerGrant {
  readonly id: string;
  readonly workload: InvokerGatedWorkload;
  readonly props: MemberProps;
}

/**
 * Who may invoke each service, and nothing else: Cloud Tasks and Cloud
 * Scheduler each reach only their own worker, the frontend reaches only the
 * API, and the release deployer reaches the API for authenticated readback.
 * No service grants `allUsers` or `allAuthenticatedUsers`. The webhooks
 * service gets no grant at all: its invoker IAM check is disabled instead
 * (`webhooksServiceProps`), and each of its routes authenticates callers.
 */
export const serviceInvokerGrants = (
  config: WorkspaceStackConfig
): ReadonlyArray<ServiceInvokerGrant> => {
  const invoker = (
    id: string,
    workload: InvokerGatedWorkload,
    serviceAccount: string
  ): ServiceInvokerGrant => ({
    id,
    workload,
    props: {
      kind: "run.service",
      name: serviceResourceName(config, workload),
      role: "roles/run.invoker",
      member: `serviceAccount:${serviceAccount}`,
    },
  });
  return [
    invoker(
      "TasksWorkerInvoker",
      "tasks-worker",
      config.serviceAccounts.tasksInvoker
    ),
    invoker(
      "SchedulerWorkerInvoker",
      "scheduler-worker",
      config.serviceAccounts.schedulerInvoker
    ),
    invoker(
      "FrontendApiInvoker",
      "api",
      config.serviceAccounts.frontendInvoker
    ),
    ...(config.stage !== "preview"
      ? [invoker("DeployerApiInvoker", "api", config.serviceAccounts.deployer)]
      : []),
  ];
};

/**
 * The API reads published mobile update assets to serve them; it never
 * writes the bucket.
 */
export const mobileUpdatesApiReadGrant = (
  config: WorkspaceStackConfig
): { readonly id: string; readonly props: MemberProps } => ({
  id: "MobileUpdatesApiRead",
  props: {
    kind: "storage.bucket",
    name: config.mobileUpdatesBucket,
    role: "roles/storage.objectViewer",
    member: `serviceAccount:${config.serviceAccounts.apiRuntime}`,
  },
});

/**
 * One accessor grant per secret and consuming workload. The secrets
 * themselves are owner-provisioned; Alchemy never holds a value.
 */
export const secretAccessorGrants = (
  config: WorkspaceStackConfig
): ReadonlyArray<{
  readonly id: string;
  readonly workload: WorkspaceWorkload;
  readonly props: MemberProps;
}> =>
  config.secrets.flatMap((secret) =>
    secret.consumers.map((workload) => ({
      id: `SecretAccess-${secret.secretId}-${workload}`,
      workload,
      props: {
        kind: "secretmanager.secret",
        name: secretResourceName(config, secret.secretId),
        role: "roles/secretmanager.secretAccessor",
        member: `serviceAccount:${workloadRuntimeServiceAccount(config, workload)}`,
      },
    }))
  );

const workloadServiceFilter = (config: WorkspaceStackConfig) =>
  `resource.labels.service_name = one_of(${Object.values(workloadServiceIds)
    .map((serviceId) => `"${serviceId}"`)
    .join(", ")})` + ` AND resource.labels.location = "${config.region}"`;

const workloadLoggingServiceFilter = (config: WorkspaceStackConfig) =>
  `resource.type = "cloud_run_revision" AND resource.labels.location = "${config.region}" AND (${Object.values(
    workloadServiceIds
  )
    .map((serviceId) => `resource.labels.service_name = "${serviceId}"`)
    .join(" OR ")})`;

const dotyposRequestEventFilter = (config: WorkspaceStackConfig) =>
  `${workloadLoggingServiceFilter(config)} AND jsonPayload.event = "dotypos_http_request"`;

export const dotyposRequestMetricProps = (config: WorkspaceStackConfig) =>
  ({
    metricId: "workspace_dotypos_requests",
    description:
      "Outbound Dotypos API requests (including sign-ins and retries) across Workspace Cloud Run workloads.",
    filter: dotyposRequestEventFilter(config),
  }) satisfies MetricProps;

export const dotyposRequestVolumeAlertProps = (
  config: WorkspaceStackConfig,
  metricId: string
): AlertPolicyProps => ({
  displayName: `Workspace ${config.stage}: Dotypos request volume near limit`,
  severity: "WARNING",
  combiner: "OR",
  labels: workspaceLabels(config),
  enabled: true,
  notificationChannels: [...config.alertNotificationChannels],
  conditions: [
    {
      displayName: "At least 120 Dotypos requests in 30 minutes",
      conditionThreshold: {
        filter: `resource.type = "cloud_run_revision" AND metric.type = "logging.googleapis.com/user/${metricId}" AND ${workloadServiceFilter(config)}`,
        aggregations: [
          {
            alignmentPeriod: "1800s",
            perSeriesAligner: "ALIGN_SUM",
            crossSeriesReducer: "REDUCE_SUM",
          },
        ],
        comparison: "COMPARISON_GT",
        thresholdValue: 119,
        duration: "0s",
      },
    },
  ],
  documentation: {
    mimeType: "text/markdown",
    content:
      "Cloud Run Dotypos requests (including sign-ins and retries) reached 120 in 30 minutes (80% of the shared 150-request/30-minute limit). Requests still sent directly from Vercel are not included in this count.",
  },
});

const apiRevisionFilter =
  'resource.type = "cloud_run_revision" AND resource.labels.service_name = "workspace-api"';

const rpcOutcomeFilter = (outcome: "defect" | "typed_failure") =>
  `${apiRevisionFilter} AND jsonPayload.event = "rpc_outcome" AND jsonPayload.annotations.rpcOutcome = "${outcome}"`;

export const rpcTypedFailureMetricProps = {
  metricId: "workspace_rpc_typed_failures",
  filter: rpcOutcomeFilter("typed_failure"),
} satisfies MetricProps;

export const rpcTypedFailureAlertProps = (
  config: WorkspaceStackConfig,
  metricId: string
): AlertPolicyProps => ({
  displayName: "Workspace production: elevated RPC typed failures",
  severity: "WARNING",
  combiner: "OR",
  labels: workspaceLabels(config),
  enabled: true,
  notificationChannels: [...config.alertNotificationChannels],
  conditions: [
    {
      displayName: "At least 20 typed failures in 10 minutes",
      conditionThreshold: {
        filter: `${apiRevisionFilter} AND metric.type = "logging.googleapis.com/user/${metricId}"`,
        aggregations: [
          {
            alignmentPeriod: "600s",
            perSeriesAligner: "ALIGN_SUM",
            crossSeriesReducer: "REDUCE_SUM",
          },
        ],
        comparison: "COMPARISON_GT",
        thresholdValue: 19,
        duration: "0s",
      },
    },
  ],
});

/** Alert definitions for the migrated workloads (#1456, #1453). */
export const alertPolicyDeclarations = (
  config: WorkspaceStackConfig
): ReadonlyArray<{ readonly id: string; readonly props: AlertPolicyProps }> => {
  const common = {
    notificationChannels: [...config.alertNotificationChannels],
    labels: workspaceLabels(config),
    enabled: true,
  };
  return [
    ...(config.stage === "production"
      ? [
          {
            id: "RpcDefectAlert",
            props: {
              ...common,
              displayName: "Workspace production: RPC defect",
              severity: "ERROR",
              combiner: "OR",
              conditions: [
                {
                  displayName: "An RPC completed with a defect",
                  conditionMatchedLog: { filter: rpcOutcomeFilter("defect") },
                },
              ],
              alertStrategy: {
                notificationRateLimit: { period: "300s" },
                autoClose: "1800s",
              },
            } satisfies AlertPolicyProps,
          },
        ]
      : []),
    {
      id: "CacheInvalidationExhaustedAlert",
      props: {
        ...common,
        displayName: `Workspace ${config.stage}: cache invalidation exhausted`,
        severity: "ERROR",
        combiner: "OR",
        conditions: [
          {
            displayName: "Cache invalidation delivery exhausted",
            conditionMatchedLog: {
              filter:
                'resource.type = "cloud_run_revision" AND severity >= ERROR AND jsonPayload.event = "cache_invalidation_exhausted"',
            },
          },
        ],
        alertStrategy: {
          notificationRateLimit: { period: "300s" },
          autoClose: "1800s",
        },
      },
    },
    {
      id: "QueueBacklogAlert",
      props: {
        ...common,
        displayName: `Workspace ${config.stage}: Cloud Tasks backlog`,
        severity: "ERROR",
        combiner: "OR",
        conditions: [
          {
            displayName: "Queue depth above 500 for 15 minutes",
            conditionThreshold: {
              filter:
                'resource.type = "cloud_tasks_queue" AND metric.type = "cloudtasks.googleapis.com/queue/depth"',
              aggregations: [
                {
                  alignmentPeriod: "300s",
                  perSeriesAligner: "ALIGN_MAX",
                },
              ],
              comparison: "COMPARISON_GT",
              thresholdValue: 500,
              duration: "900s",
            },
          },
        ],
        documentation: {
          mimeType: "text/markdown",
          content:
            "Outstanding Cloud Tasks work is above its window. Check the durable intents for the queue before re-driving.",
        },
      },
    },
    {
      id: "ServerErrorRateAlert",
      props: {
        ...common,
        displayName: `Workspace ${config.stage}: Cloud Run 5xx responses`,
        severity: "ERROR",
        combiner: "OR",
        conditions: [
          {
            displayName: "5xx responses above 1 per second for 10 minutes",
            conditionThreshold: {
              filter: `resource.type = "cloud_run_revision" AND metric.type = "run.googleapis.com/request_count" AND metric.labels.response_code_class = "5xx" AND ${workloadServiceFilter(config)}`,
              aggregations: [
                {
                  alignmentPeriod: "60s",
                  perSeriesAligner: "ALIGN_RATE",
                  crossSeriesReducer: "REDUCE_SUM",
                  groupByFields: ["resource.labels.service_name"],
                },
              ],
              comparison: "COMPARISON_GT",
              thresholdValue: 1,
              duration: "600s",
            },
          },
        ],
      },
    },
    {
      id: "SchedulerFailureAlert",
      props: {
        ...common,
        displayName: `Workspace ${config.stage}: Cloud Scheduler job failure`,
        severity: "WARNING",
        combiner: "OR",
        conditions: [
          {
            displayName: "A scheduler attempt failed",
            conditionMatchedLog: {
              filter:
                'resource.type = "cloud_scheduler_job" AND severity >= ERROR AND resource.labels.job_id =~ "^workspace-"',
            },
          },
        ],
        alertStrategy: {
          notificationRateLimit: { period: "3600s" },
          autoClose: "86400s",
        },
      },
    },
    {
      id: "DotyposRateLimitedAlert",
      props: {
        ...common,
        displayName: `Workspace ${config.stage}: Dotypos rate limit reached`,
        severity: "ERROR",
        combiner: "OR",
        conditions: [
          {
            displayName: "Dotypos answered 429 Too Many Requests",
            conditionMatchedLog: {
              filter: `${dotyposRequestEventFilter(config)} AND jsonPayload.annotations.dotyposOutcome = "rate_limited"`,
            },
          },
        ],
        alertStrategy: {
          notificationRateLimit: { period: "300s" },
          autoClose: "1800s",
        },
        documentation: {
          mimeType: "text/markdown",
          content:
            "Dotypos answered HTTP 429 Too Many Requests on a Workspace Cloud Run workload. Inspect workspace_dotypos_requests to identify the caller and check whether requests still sent from Vercel contributed.",
        },
      },
    },
  ];
};
