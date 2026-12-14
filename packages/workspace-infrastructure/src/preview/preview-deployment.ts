import { taggedCloudRunOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Schema from "effect/Schema";
import { holdCleanupRetryDuration } from "../contracts/queue-contracts";
import { toGcpDuration } from "../resources/queue-declarations";
import {
  legacyPreviewSeedRevision,
  type PreviewRole,
  type PreviewTarget,
  previewAccountingKeyPrefix,
  previewApiSecrets,
  previewAutomationQueue,
  previewAutomationQueues,
  previewCacheBypassSecret,
  previewCacheInvalidationQueue,
  previewCacheInvalidationQueueEnvironment,
  previewCacheInvokerGrants,
  previewCacheStackResources,
  previewCommitLabel,
  previewDatabaseSecret,
  previewEmailSecret,
  previewGenerationLabel,
  previewHoldCleanupQueue,
  previewInvokerOwnerLabel,
  previewNeonBranchLabel,
  previewPaymentQueues,
  previewPilot,
  previewPilotLabel,
  previewProject,
  previewProviderSecrets,
  previewRegion,
  previewReservationAccessSecret,
  previewRevision,
  previewRuntimeAccounts,
  previewSeedRevision,
  previewServiceOrigin,
  previewTargetGeneration,
  previewTasksInvoker,
  previewTopicQueueEnvironment,
  previewTopicQueues,
  previewTrafficTag,
  previewWorkerFulfillmentKeys,
  previewWorkerTag,
  stackManagedTasksInvoker,
} from "./preview-services";

export const PreviewInvokerPolicy = Schema.Struct({
  bindings: Schema.optional(
    Schema.Array(
      Schema.Struct({
        role: Schema.String,
        members: Schema.Array(Schema.String),
        condition: Schema.optional(Schema.Unknown),
      })
    )
  ),
});

const hasRoleGrant = (
  policy: typeof PreviewInvokerPolicy.Type,
  role: string,
  email: string
) =>
  policy.bindings?.some(
    (binding) =>
      binding.role === role &&
      binding.condition === undefined &&
      binding.members.includes(`serviceAccount:${email}`)
  );

const hasInvokerGrant = (
  policy: typeof PreviewInvokerPolicy.Type,
  email: string
) => hasRoleGrant(policy, "roles/run.invoker", email);

const hasPublicMember = (policy: typeof PreviewInvokerPolicy.Type) =>
  (policy.bindings ?? []).some(({ members }) =>
    members.some(
      (member) => member === "allUsers" || member === "allAuthenticatedUsers"
    )
  );

export const requirePreviewInvokerPolicy = (
  role: PreviewRole,
  policy: typeof PreviewInvokerPolicy.Type,
  invokers?: PreviewTarget["workerInvokers"]
) => {
  if (hasPublicMember(policy)) {
    throw new Error(`The ${role} preview service has a public IAM binding`);
  }
  if (!invokers || role === "api") return;
  const email = role === "tasks-worker" ? invokers.tasks : invokers.scheduler;
  if (!hasInvokerGrant(policy, email)) {
    throw new Error(`Cannot confirm the approved ${role} preview invoker`);
  }
};

/** The full Cloud Tasks name of a sandbox queue. */
export const previewQueueName = (queueId: string) =>
  `projects/${previewProject}/locations/${previewRegion}/queues/${queueId}`;

/** A queue of the manual preview and the runtimes that enqueue to it. */
export type PreviewManualQueue = {
  readonly queueId: string;
  readonly purpose: string;
  readonly enqueuers: readonly string[];
};

/**
 * The manual queues a generation publishes to. Workers plan automation;
 * the API and both workers may settle a payment; only the API books and
 * retries holds, so only it schedules their cleanup.
 */
export const previewManualQueues = (
  target: Pick<
    Candidate,
    "automationQueue" | "paymentQueues" | "holdCleanupQueue"
  >
): readonly PreviewManualQueue[] => [
  ...(target.automationQueue
    ? [
        {
          queueId: target.automationQueue,
          purpose: "automation units",
          enqueuers: [previewRuntimeAccounts.worker],
        },
      ]
    : []),
  ...(target.paymentQueues
    ? Object.entries(previewPaymentQueues).map(([topic, { queueId }]) => ({
        queueId,
        purpose: topic.replace("workspace-", "").replaceAll("-", " "),
        enqueuers: [previewRuntimeAccounts.api, previewRuntimeAccounts.worker],
      }))
    : []),
  ...(target.holdCleanupQueue
    ? [
        {
          queueId: target.holdCleanupQueue,
          purpose: "reservation hold cleanup",
          enqueuers: [previewRuntimeAccounts.api],
        },
      ]
    : []),
];

/** The cache invalidation queue the stack creates, and who publishes to it. */
export const previewCacheQueue: PreviewManualQueue = {
  queueId: previewCacheInvalidationQueue.queueId,
  purpose: "cache invalidation",
  enqueuers: [previewRuntimeAccounts.api, previewRuntimeAccounts.worker],
};

/**
 * One row of the backend preview stack's Alchemy state, reduced to what says
 * the stack owns a resource and what a removal does to it.
 */
export const PreviewStackStateRow = Schema.Struct({
  status: Schema.String,
  removalPolicy: Schema.optional(Schema.String),
  props: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      member: Schema.optional(Schema.String),
    })
  ),
  attr: Schema.optional(
    Schema.Struct({ name: Schema.optional(Schema.String) })
  ),
  old: Schema.optional(
    Schema.Struct({
      attr: Schema.optional(
        Schema.Struct({ name: Schema.optional(Schema.String) })
      ),
    })
  ),
});
export type PreviewStackStateRow = typeof PreviewStackStateRow.Type;

/**
 * Who holds the sandbox cache invalidation queue. It keeps the default topic
 * name, so another stack may own a queue of that name. The stack owns only a
 * queue its state records. A recorded queue that no longer exists holds no
 * tasks, so it counts as absent.
 */
export const previewCacheQueueOwner = (
  row: PreviewStackStateRow | undefined,
  queueExists: boolean
) => {
  if (!row) return queueExists ? "foreign" : "absent";
  const name = row.status === "updating" ? row.old?.attr?.name : row.attr?.name;
  if (
    name !== undefined &&
    name !== previewQueueName(previewCacheQueue.queueId)
  ) {
    throw new Error(
      "The backend preview state records an unexpected cache invalidation queue"
    );
  }
  if (!queueExists) return "absent";
  if (
    !name ||
    !["created", "updated", "updating", "deleting"].includes(row.status)
  ) {
    throw new Error(
      "Cannot verify ownership of the preview cache invalidation queue"
    );
  }
  return "stack";
};
export type PreviewCacheQueueOwner = ReturnType<typeof previewCacheQueueOwner>;

/**
 * The stack creates the cache queue on the first cache opt-in and never
 * adopts one it did not create: an adopted queue would be deleted with its
 * owner's tasks on the next opt-out or cleanup.
 */
export const requirePreviewCacheQueueOwner = (
  owner: PreviewCacheQueueOwner,
  target: Pick<Candidate, "cacheInvalidation">
) => {
  if (owner === "foreign" && target.cacheInvalidation) {
    throw new Error(
      "The sandbox cache invalidation queue belongs to another owner"
    );
  }
};

/** The stack-owned queues an opt-out, a transition or cleanup must drain. */
export const previewStackQueues = (owner: PreviewCacheQueueOwner) =>
  owner === "stack" ? [previewCacheQueue.queueId] : [];

const invokerOf = (row: PreviewStackStateRow) =>
  row.props?.name?.match(/\/serviceAccounts\/([^/]+)$/)?.[1];

/**
 * Rows recorded before the stack retained the paired invoker's grants still
 * revoke them on removal. Only an apply that keeps declaring a grant records
 * the retention, so refuse an apply that would remove or replace one first.
 * Only a matching stack-managed Run invoker grant proves a legacy grant
 * can be removed, including when a partial apply left no worker to inspect.
 */
export const requirePreviewCacheGrantRetention = (
  rows: ReadonlyMap<string, PreviewStackStateRow>,
  services: PreviewSnapshot,
  target?: Candidate
) => {
  const runGrant = rows.get(previewCacheStackResources.tasksInvoker);
  const managedMember = runGrant?.props?.member;
  if (
    target?.workerInvokers &&
    runGrant &&
    (!managedMember ||
      managedMember === `serviceAccount:${target.workerInvokers.tasks}`)
  ) {
    throw new Error(
      "Cannot reuse a stack-managed task invoker for paired delivery"
    );
  }
  const operatorInvokers = new Set([target?.workerInvokers?.tasks]);
  for (const service of services.values()) {
    if (service.labels?.[previewInvokerOwnerLabel] === "operator") {
      operatorInvokers.add(
        environmentOf(service).get("WORKSPACE_TASKS_INVOKER_EMAIL")
      );
    }
  }
  const kept = target?.workerInvokers && target.cacheInvalidation?.invokerEmail;
  for (const id of previewCacheInvokerGrants) {
    const row = rows.get(id);
    if (!row) continue;
    if (row.removalPolicy === "retain") {
      // A replacement uses the incoming resource's removal policy.
      if (target && stackManagedTasksInvoker(target)) {
        throw new Error(
          "Disable paired cache delivery before switching to a cache-only invoker"
        );
      }
      continue;
    }
    const invoker = invokerOf(row);
    if (
      !invoker ||
      (invoker !== kept &&
        (managedMember !== `serviceAccount:${invoker}` ||
          operatorInvokers.has(invoker)))
    ) {
      throw new Error(
        "Redeploy the paired cache pilot unchanged before removing its invoker grants"
      );
    }
    // Incoming retention would also keep the outgoing cache-only grants.
    if (kept && invoker !== kept) {
      throw new Error(
        "Disable cache-only delivery before switching to paired cache delivery"
      );
    }
  }
};

export const PreviewQueueReadback = Schema.Struct({
  name: Schema.String,
  state: Schema.optional(Schema.String),
  httpTarget: Schema.optional(Schema.Unknown),
  retryConfig: Schema.optional(
    Schema.Struct({
      maxRetryDuration: Schema.optional(Schema.String),
    })
  ),
});

/**
 * The operator provisions each manual queue and its grants. The deployment
 * only reads them, before and after it applies a generation. The stack's
 * cache invalidation queue must pass the same check after each apply.
 */
export const requirePreviewManualQueue = (
  { queueId, purpose, enqueuers }: PreviewManualQueue,
  queue: typeof PreviewQueueReadback.Type,
  policy: typeof PreviewInvokerPolicy.Type
) => {
  // A queue-level HTTP target would override each task's tagged worker URL.
  if (
    queue.name !== previewQueueName(queueId) ||
    queue.state !== "RUNNING" ||
    queue.httpTarget !== undefined
  ) {
    throw new Error(
      `The manual preview ${purpose} queue must be running with per-task HTTP targets`
    );
  }
  if (
    queueId === previewHoldCleanupQueue.queueId &&
    queue.retryConfig?.maxRetryDuration !==
      toGcpDuration(holdCleanupRetryDuration)
  ) {
    throw new Error(
      "The manual preview hold cleanup queue must match the hold cleanup retry duration"
    );
  }
  if (hasPublicMember(policy)) {
    throw new Error(
      `The manual preview ${purpose} queue has a public IAM binding`
    );
  }
  if (
    !enqueuers.every((email) =>
      hasRoleGrant(policy, "roles/cloudtasks.enqueuer", email)
    )
  ) {
    throw new Error(
      `Cannot confirm the manual preview runtimes may enqueue ${purpose}`
    );
  }
};

/** Each enqueuer signs its tasks' OIDC tokens as the tasks invoker. */
export const requirePreviewTasksInvokerUsers = (
  queues: readonly PreviewManualQueue[],
  policy: typeof PreviewInvokerPolicy.Type
) => {
  const users = new Set(queues.flatMap(({ enqueuers }) => enqueuers));
  if (
    ![...users].every((email) =>
      hasRoleGrant(policy, "roles/iam.serviceAccountUser", email)
    )
  ) {
    throw new Error(
      "Cannot confirm the manual preview runtimes may act as the tasks invoker"
    );
  }
};

const Environment = Schema.Struct({
  name: Schema.String,
  value: Schema.optional(Schema.String),
  valueSource: Schema.optional(
    Schema.Struct({
      secretKeyRef: Schema.Struct({
        secret: Schema.String,
        version: Schema.String,
      }),
    })
  ),
});
export const PreviewServiceReadback = Schema.Struct({
  uri: Schema.optional(Schema.String),
  urls: Schema.optional(Schema.Array(Schema.String)),
  labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  reconciling: Schema.optional(Schema.Boolean),
  invokerIamDisabled: Schema.optional(Schema.Boolean),
  latestReadyRevision: Schema.optional(Schema.String),
  terminalCondition: Schema.optional(Schema.Struct({ state: Schema.String })),
  template: Schema.optional(
    Schema.Struct({
      revision: Schema.optional(Schema.String),
      containers: Schema.Array(
        Schema.Struct({
          image: Schema.String,
          env: Schema.optional(Schema.Array(Environment)),
        })
      ),
    })
  ),
  trafficStatuses: Schema.optional(
    Schema.Array(
      Schema.Struct({
        revision: Schema.String,
        percent: Schema.optional(Schema.Finite),
        tag: Schema.optional(Schema.String),
        uri: Schema.optional(Schema.String),
      })
    )
  ),
});
export type PreviewServiceReadback = typeof PreviewServiceReadback.Type;
export type PreviewSnapshot = ReadonlyMap<PreviewRole, PreviewServiceReadback>;

const revisionName = (value: string | undefined) => value?.split("/").at(-1);

export const resolvePreviewServiceOrigin = (
  role: PreviewRole,
  service: PreviewServiceReadback | undefined
) => {
  const origin = previewServiceOrigin(role);
  return service?.uri === origin || service?.urls?.includes(origin)
    ? origin
    : undefined;
};

const hasSeedTemplate = (
  role: PreviewRole,
  service: PreviewServiceReadback
) => {
  const name = revisionName(service.template?.revision);
  return (
    name === previewSeedRevision(role) ||
    name === legacyPreviewSeedRevision(role)
  );
};

export const legacySeedRolesFrom = (services: PreviewSnapshot) =>
  Array.from(services).flatMap(([role, service]) =>
    service.trafficStatuses?.some(
      ({ revision, percent, tag }) =>
        percent === 100 &&
        !tag &&
        revisionName(revision) === legacyPreviewSeedRevision(role)
    )
      ? [role]
      : []
  );

export const canResumePreviewSeed = (services: PreviewSnapshot) =>
  Array.from(services).every(
    ([role, service]) =>
      !service.reconciling &&
      !service.invokerIamDisabled &&
      !service.labels?.[previewPilotLabel] &&
      hasSeedTemplate(role, service)
  );

const environmentOf = (service: PreviewServiceReadback) =>
  new Map(
    service.template?.containers[0]?.env?.map((item) => [item.name, item.value])
  );

// The manual queues the current services publish to, even after their
// protected setting was removed.
const queuesInUse = (services: PreviewSnapshot) =>
  new Set(
    [...services.values()].flatMap((service) => {
      const env = environmentOf(service);
      return [
        ...(env.has("WORKSPACE_AUTOMATION_TASKS_QUEUE_ID")
          ? [previewAutomationQueues.manual]
          : []),
        ...Object.values(previewTopicQueues)
          .filter(({ variable }) => env.has(variable))
          .map(({ queueId }) => queueId),
      ];
    })
  );

/**
 * The manual queues that must drain before a transition or cleanup. A
 * partial apply may have updated only the API. Only the same ready tasks
 * worker generation can still receive work addressed to its old tag. The
 * stack's own queues drain whenever the stack holds them, whatever the
 * services name: a removal deletes them, and a partial apply may have
 * created one before any service named it.
 */
export const previewQueuesToDrain = (
  services: PreviewSnapshot,
  {
    candidate,
    appliedVersion,
    stackQueues = [],
  }: {
    readonly candidate?: Candidate;
    readonly appliedVersion?: string;
    readonly stackQueues?: readonly string[];
  } = {}
) => {
  const worker = services.get("tasks-worker");
  const target =
    candidate && appliedVersion
      ? { ...candidate, databaseVersion: appliedVersion }
      : undefined;
  const sameWorker =
    worker !== undefined &&
    target !== undefined &&
    worker.labels?.[previewGenerationLabel] ===
      previewTargetGeneration(target) &&
    revisionName(worker.latestReadyRevision) ===
      previewRevision("tasks-worker", target);
  const manual = candidate
    ? previewManualQueues(candidate).map(({ queueId }) => queueId)
    : [];
  const wanted = new Set([
    ...manual,
    ...(candidate?.cacheInvalidation ? [previewCacheQueue.queueId] : []),
  ]);
  return [
    ...new Set([...queuesInUse(services), ...stackQueues, ...manual]),
  ].filter((queueId) => !wanted.has(queueId) || !sameWorker);
};

export const requireOwnedServices = (
  services: PreviewSnapshot,
  pr: string,
  neonBranch: string
) => {
  for (const [role, service] of services) {
    const owner = service.labels?.[previewPilotLabel];
    if (service.reconciling || service.invokerIamDisabled) {
      throw new Error(
        "Preview service is changing or its invoker check is disabled"
      );
    }
    if (!owner && hasSeedTemplate(role, service)) {
      continue;
    }
    if (
      owner !== previewPilot(pr) ||
      service.labels?.[previewNeonBranchLabel] !== neonBranch
    ) {
      throw new Error(
        "Preview service is owned by a different pilot or Neon branch"
      );
    }
  }
};

type Candidate = Omit<PreviewTarget, "databaseVersion">;

const secretBindingMatches = (
  service: PreviewServiceReadback,
  name: string,
  secret: string,
  version: string | undefined
) => {
  const entry = service.template?.containers[0]?.env?.find(
    (item) => item.name === name
  );
  const reference = entry?.valueSource?.secretKeyRef;
  return version === undefined
    ? entry === undefined
    : reference?.secret === secret && reference.version === version;
};

// A worker opens snapshots with the API's active key only on the payment
// queue opt-in, and carries no accounting key of any other ID.
const matchesWorkerFulfillmentKeys = (
  role: PreviewRole,
  service: PreviewServiceReadback,
  target: Candidate
) => {
  const key = previewWorkerFulfillmentKeys(role, target)?.accountingSnapshotKey;
  const env = environmentOf(service);
  const keys = [...env.keys()].filter((name) =>
    name.startsWith(previewAccountingKeyPrefix)
  );
  return (
    env.get("ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID") === key?.keyId &&
    keys.length === (key ? 1 : 0) &&
    keys.every((name) => name === `${previewAccountingKeyPrefix}${key?.keyId}`)
  );
};

// The API keeps its own public origin; workers carry one only with providers.
const matchesPreviewProviders = (
  role: PreviewRole,
  service: PreviewServiceReadback,
  target: Candidate
) =>
  (role === "api" ||
    (environmentOf(service).get("WORKSPACE_PUBLIC_ORIGIN") ===
      (target.workerProviders ? target.publicOrigin : undefined) &&
      matchesWorkerFulfillmentKeys(role, service, target))) &&
  previewProviderSecrets(role, target).every(([name, secret, version]) =>
    secretBindingMatches(service, name, secret, version)
  );

const matchesPreviewWorkerSettings = (
  role: PreviewRole,
  service: PreviewServiceReadback,
  target: Candidate
) => {
  const env = environmentOf(service);
  const tasks = previewTasksInvoker(target);
  const scheduler =
    role === "scheduler-worker" ? target.workerInvokers?.scheduler : undefined;
  const callback =
    role === "tasks-worker" ? target.cacheInvalidation : undefined;
  const cacheQueue = previewCacheInvalidationQueueEnvironment(target);
  return (
    !env.has("FIO_QR_PAYMENTS_ENABLED") &&
    !env.has("FIO_RECEIVING_ACCOUNTS") &&
    env.get("WORKSPACE_TASKS_PROJECT_ID") ===
      (tasks ? previewProject : undefined) &&
    env.get("WORKSPACE_TASKS_LOCATION") ===
      (tasks ? previewRegion : undefined) &&
    env.get("WORKSPACE_TASKS_AUDIENCE") ===
      (tasks ? target.workerBaseOrigin : undefined) &&
    env.get("WORKSPACE_TASKS_INVOKER_EMAIL") === tasks &&
    env.get("WORKSPACE_SCHEDULER_INVOKER_EMAIL") === scheduler &&
    env.get("WORKSPACE_SCHEDULER_AUDIENCE") ===
      (scheduler ? previewServiceOrigin("scheduler-worker") : undefined) &&
    env.get("WORKSPACE_AUTOMATION_TASKS_QUEUE_ID") ===
      previewAutomationQueue(role, target) &&
    previewTopicQueueEnvironment(role, target).every(
      ({ name, value }) => env.get(name) === value
    ) &&
    (cacheQueue.value === undefined
      ? !env.has(cacheQueue.name)
      : env.get(cacheQueue.name) === cacheQueue.value) &&
    env.get("WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN") ===
      (callback ? target.publicOrigin : undefined) &&
    secretBindingMatches(
      service,
      "VERCEL_AUTOMATION_BYPASS_SECRET",
      previewCacheBypassSecret,
      callback?.bypassVersion
    ) &&
    matchesPreviewProviders(role, service, target)
  );
};

const matchesPreviewAuth = (
  service: PreviewServiceReadback,
  target: Candidate
) => {
  return (
    environmentOf(service).get("WORKSPACE_PUBLIC_ORIGIN") ===
      target.publicOrigin &&
    secretBindingMatches(
      service,
      "EMAIL_API_KEY",
      previewEmailSecret,
      target.emailApiKeyVersion
    ) &&
    environmentOf(service).get("ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID") ===
      target.accountingSnapshotKey?.keyId &&
    secretBindingMatches(
      service,
      ...previewReservationAccessSecret(target.capabilitySigningVersion)
    ) &&
    previewApiSecrets(target).every(([name, secret, version]) =>
      secretBindingMatches(service, name, secret, version)
    )
  );
};

// A pre-existing grant may belong to a prior operator deployment even if
// the current generation has no invokers. Alchemy deletes members it adopts.
export const requireTaskInvokerOwnership = (
  services: PreviewSnapshot,
  target: Candidate,
  policy: typeof PreviewInvokerPolicy.Type
) => {
  const previous = services.get("tasks-worker");
  const email = previewTasksInvoker(target);
  if (!email) return;
  const sameInvoker =
    previous &&
    environmentOf(previous).get("WORKSPACE_TASKS_INVOKER_EMAIL") === email;
  const operatorOwned =
    previous?.labels?.[previewInvokerOwnerLabel] === "operator";
  if (sameInvoker && operatorOwned !== Boolean(target.workerInvokers)) {
    throw new Error(
      "Cannot change ownership of the same preview task invoker grant"
    );
  }
  if (
    !sameInvoker &&
    stackManagedTasksInvoker(target) &&
    hasInvokerGrant(policy, email)
  ) {
    throw new Error("Cannot adopt an existing preview task invoker grant");
  }
};

/** Reuse a version from a partial apply or exact retry, and refuse drift. */
export const versionFromAppliedCandidate = (
  services: PreviewSnapshot,
  target: Candidate
) => {
  const versions = new Set<string>();
  for (const [role, service] of services) {
    const environment = environmentOf(service);
    if (
      environment.get("WORKSPACE_PREVIEW_COMMIT_SHA") !==
        target.binding.commitSha ||
      environment.get("WORKSPACE_PREVIEW_DEPLOYMENT_ID") !==
        target.binding.deploymentId
    ) {
      continue;
    }
    const version = environment.get("WORKSPACE_PREVIEW_DATABASE_VERSION");
    if (
      !version ||
      !secretBindingMatches(
        service,
        "DATABASE_URL",
        previewDatabaseSecret,
        version
      ) ||
      service.template?.containers[0]?.image !== target.image ||
      environment.get("WORKSPACE_PREVIEW_BRANCH_TAG") !==
        target.binding.branchTag ||
      environment.get("WORKSPACE_PREVIEW_DATABASE_ENDPOINT") !==
        target.binding.databaseEndpoint ||
      environment.get("WORKSPACE_PREVIEW_SIGNING_VERSION") !==
        target.signingVersion ||
      !matchesPreviewWorkerSettings(role, service, target) ||
      (role === "api" && !matchesPreviewAuth(service, target))
    ) {
      throw new Error(
        "An immutable deployment already has a different backend candidate"
      );
    }
    versions.add(version);
  }
  if (versions.size > 1) {
    throw new Error(
      "The deployed candidate has inconsistent database versions"
    );
  }
  return versions.values().next().value;
};

export const verifyPreviewRouting = (
  role: PreviewRole,
  service: PreviewServiceReadback | undefined,
  target: PreviewTarget
) => {
  const revision = previewRevision(role, target);
  const tag = previewTrafficTag(role, target);
  const traffic = service?.trafficStatuses ?? [];
  const [defaultTraffic] = traffic.filter((entry) => (entry.percent ?? 0) > 0);
  const [taggedTraffic] = traffic.filter((entry) => entry.tag === tag);
  const origin = resolvePreviewServiceOrigin(role, service);
  const deterministicTagOrigin = origin && taggedCloudRunOrigin(origin, tag);
  const taggedUri = taggedTraffic?.uri;
  const reportedTagOrigin =
    service?.uri && taggedCloudRunOrigin(service.uri, tag);
  const container = service?.template?.containers[0];
  if (
    !service ||
    service.reconciling ||
    service.invokerIamDisabled ||
    service.terminalCondition?.state !== "CONDITION_SUCCEEDED" ||
    service.labels?.[previewGenerationLabel] !==
      previewTargetGeneration(target) ||
    service.labels[previewInvokerOwnerLabel] !==
      (target.workerInvokers ? "operator" : undefined) ||
    service.labels[previewCommitLabel] !== target.binding.commitSha ||
    service.labels[previewNeonBranchLabel] !== target.neonBranch ||
    revisionName(service.latestReadyRevision) !== revision ||
    container?.image !== target.image ||
    traffic.length !== 2 ||
    defaultTraffic?.percent !== 100 ||
    revisionName(defaultTraffic.revision) !==
      previewSeedRevision(role, target) ||
    taggedTraffic?.percent ||
    revisionName(taggedTraffic?.revision) !== revision ||
    !deterministicTagOrigin ||
    !taggedUri ||
    (taggedUri !== deterministicTagOrigin && taggedUri !== reportedTagOrigin)
  ) {
    throw new Error(
      `Generation did not converge on the ${role} preview service`
    );
  }
  const environment = environmentOf(service);
  if (
    !matchesPreviewWorkerSettings(role, service, target) ||
    environment.get("WORKSPACE_PREVIEW_WORKER_ORIGIN") !==
      taggedCloudRunOrigin(target.workerBaseOrigin, previewWorkerTag(target)) ||
    environment.get("WORKSPACE_PREVIEW_DATABASE_VERSION") !==
      target.databaseVersion ||
    environment.get("WORKSPACE_PREVIEW_DATABASE_ENDPOINT") !==
      target.binding.databaseEndpoint ||
    !secretBindingMatches(
      service,
      "DATABASE_URL",
      previewDatabaseSecret,
      target.databaseVersion
    ) ||
    (role === "api" && !matchesPreviewAuth(service, target))
  ) {
    throw new Error(
      `Generation is bound to an unexpected ${role} destination, database, or auth configuration`
    );
  }
};

export const previewSnapshotFence = (services: PreviewSnapshot) =>
  JSON.stringify(
    Array.from(services, ([role, service]) => [
      role,
      service.labels?.[previewGenerationLabel] ?? null,
      revisionName(service.template?.revision) ?? null,
      service.trafficStatuses?.map(({ revision, tag, percent }) => [
        revision,
        tag,
        percent,
      ]),
    ])
  );
