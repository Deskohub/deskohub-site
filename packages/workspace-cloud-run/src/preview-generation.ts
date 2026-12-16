import * as Schema from "effect/Schema";
import {
  previewApiService,
  previewDeploymentIdPattern,
} from "./preview-identity.mjs";

export {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewRuntimeGeneration,
} from "./preview-identity.mjs";

export const previewProbePath = "/api/internal/backend-preview";
export const previewRpcPath = "/rpc/preview";

/** The manual preview and its callers share the sandbox service identities. */
export const previewProject = "deskohub-workspace-sandbox";
export const previewProjectNumber = "759037106024";
export const previewRegion = "europe-west1";
export const previewServices = {
  api: previewApiService,
  "tasks-worker": "workspace-tasks-preview",
  "scheduler-worker": "workspace-scheduler-preview",
} as const;

export type PreviewRole = keyof typeof previewServices;

/**
 * The API name the manual preview used before it moved to
 * `workspace-api-pilot`. Another sandbox service still holds it. It only
 * widens refusals and never identifies, routes to or approves the pilot.
 */
export const retiredPreviewApiService = "workspace-api-preview";

/** Every service name the manual preview refuses work for. */
export const manualPreviewRefusedServices: ReadonlySet<string> = new Set([
  ...Object.values(previewServices),
  retiredPreviewApiService,
]);

export const nightlyWorkerServices = {
  "tasks-worker": "workspace-tasks-nightly",
  "scheduler-worker": "workspace-scheduler-nightly",
} as const;

const previewServiceHost = (service: string) =>
  `${service}-${previewProjectNumber}.${previewRegion}.run.app`;

export const previewServiceOrigin = (role: PreviewRole) =>
  `https://${previewServiceHost(previewServices[role])}`;

/**
 * Operator-provisioned sandbox queues for automation units. Each preview
 * deployment names its queue; none falls back to the shared default queue.
 */
export const previewAutomationQueues = {
  manual: "workspace-email-automation-unit-preview",
  nightly: "workspace-email-automation-unit-nightly",
} as const;

/**
 * Operator-provisioned sandbox queues for the manual preview's paid
 * fulfillment and the late payment recovery its settlement enqueues, with the
 * variable that names each one. A manual preview without them refuses both
 * topics instead of using a shared default queue.
 */
export const previewPaymentQueues = {
  "workspace-paid-fulfillment": {
    queueId: "workspace-paid-fulfillment-preview",
    variable: "WORKSPACE_PAID_FULFILLMENT_TASKS_QUEUE_ID",
  },
  "workspace-late-payment-recovery": {
    queueId: "workspace-late-payment-recovery-preview",
    variable: "WORKSPACE_LATE_PAYMENT_RECOVERY_TASKS_QUEUE_ID",
  },
} as const;

/**
 * The operator-provisioned sandbox queue for the delayed reservation hold
 * cleanup the manual preview API schedules at each hold's expiry, with the
 * variable that names it. A manual preview without it refuses the topic
 * instead of using a shared default queue.
 */
export const previewHoldCleanupQueues = {
  "workspace-reservation-hold-cleanup": {
    queueId: "workspace-reservation-hold-cleanup-preview",
    variable: "WORKSPACE_RESERVATION_HOLD_CLEANUP_TASKS_QUEUE_ID",
  },
} as const;

/**
 * The sandbox cache invalidation queue the manual preview publishes to, with
 * the internal variable its templates derive from the approved cache
 * invalidation opt-in. A manual preview without the variable refuses the
 * topic, even when worker invokers give it Cloud Tasks settings. The queue
 * keeps the default topic name; the backend preview stack creates it only on
 * the cache invalidation opt-in.
 */
export const previewCacheInvalidationQueue = {
  queueId: "workspace-cache-invalidation",
  variable: "WORKSPACE_CACHE_INVALIDATION_TASKS_QUEUE_ID",
} as const;

/**
 * Every topic the manual preview delivers only through a dedicated sandbox
 * queue and its tagged tasks worker.
 */
export const previewTopicQueues = {
  ...previewPaymentQueues,
  ...previewHoldCleanupQueues,
} as const;
export type PreviewQueueTopic = keyof typeof previewTopicQueues;
export const isPreviewQueueTopic = (
  topic: string
): topic is PreviewQueueTopic => Object.hasOwn(previewTopicQueues, topic);

export const PreviewPublicOrigin = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/
  ),
  Schema.makeFilter((origin) => !origin.includes("-git-"))
);

export const previewFrontendOrigin = (host: string | undefined) => {
  const origin = `https://${host}`;
  return Schema.is(PreviewPublicOrigin)(origin) ? origin : undefined;
};

export const PreviewCommitSha = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}$/)
);
export const PreviewDeploymentId = Schema.String.check(
  Schema.isPattern(previewDeploymentIdPattern)
);
export const PreviewNeonBranchId = Schema.String.check(
  Schema.isPattern(/^br-[a-z0-9-]{1,60}$/)
);

/** Use the Cloud Run service origin as the audience for all of its tags. */
export const taggedCloudRunOrigin = (serviceOrigin: string, tag: string) => {
  const url = URL.parse(serviceOrigin);
  if (
    url?.origin !== serviceOrigin ||
    url.protocol !== "https:" ||
    url.port ||
    !/^[a-z0-9.-]+\.run\.app$/.test(url.hostname) ||
    url.hostname.includes("---") ||
    !/^[a-z][a-z0-9-]{0,24}$/.test(tag)
  ) {
    return undefined;
  }
  const hostname = `${tag}---${url.hostname}`;
  return hostname.split(".").every((label) => label.length <= 63)
    ? `https://${hostname}`
    : undefined;
};

const previewServiceHosts = new Set(
  [...manualPreviewRefusedServices].map(previewServiceHost)
);

/**
 * Whether a URL points at any manual preview service or any of its tags,
 * well-formed or not. Use it to refuse work, never to approve a destination.
 */
export const isManualPreviewServiceUrl = (url: string) => {
  const hostname = URL.parse(url)?.hostname ?? "";
  return previewServiceHosts.has(hostname.split("---").at(-1) ?? "");
};

/** Whether an origin is a generation tag of the manual preview tasks worker. */
export const isTaggedPreviewWorkerOrigin = (origin: string) => {
  const tag = URL.parse(origin)?.hostname.split("---")[0] ?? "";
  return (
    /^g-[0-9a-f]{16}$/.test(tag) &&
    origin === taggedCloudRunOrigin(previewServiceOrigin("tasks-worker"), tag)
  );
};

export const PreviewRuntimeBinding = Schema.Struct({
  commitSha: PreviewCommitSha,
  deploymentId: PreviewDeploymentId,
  branchTag: Schema.String.check(Schema.isPattern(/^(b-[0-9a-f]{12}|main)$/)),
  databaseEndpoint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type PreviewRuntimeBinding = typeof PreviewRuntimeBinding.Type;
