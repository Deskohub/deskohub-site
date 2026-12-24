import type { ServiceProps } from "@alchemy.run/gcp/Run/Service";
import {
  PreviewNeonBranchId,
  PreviewPublicOrigin,
  type PreviewRole,
  PreviewRuntimeBinding,
  previewAutomationQueues,
  previewCacheInvalidationQueue,
  previewHoldCleanupQueues,
  previewPaymentQueues,
  previewProject,
  previewRegion,
  previewRuntimeGeneration,
  previewServiceOrigin,
  previewServices,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { Option } from "effect";
import * as Schema from "effect/Schema";

export {
  type PreviewRole,
  previewAutomationQueues,
  previewCacheInvalidationQueue,
  previewHoldCleanupQueues,
  previewPaymentQueues,
  previewProject,
  previewProjectNumber,
  previewRegion,
  previewServiceOrigin,
  previewServices,
  previewTopicQueues,
} from "@deskohub/workspace-cloud-run/preview-generation";

/** The manual preview's dedicated reservation hold cleanup queue. */
export const previewHoldCleanupQueue =
  previewHoldCleanupQueues["workspace-reservation-hold-cleanup"];

export const previewStateBucket = `${previewProject}-backend-preview-state`;
export const previewStage = "preview";
export const previewStackName = "DeskohubWorkspaceBackendPreview";

/**
 * Logical IDs of the resources the backend preview stack declares on the
 * cache invalidation opt-in. Its Alchemy state rows say which of them the
 * stack owns.
 */
export const previewCacheStackResources = {
  queue: "PreviewCacheInvalidationQueue",
  tasksInvoker: "PreviewCacheInvalidationInvoker",
  tokenCreator: "PreviewCloudTasksTokenCreator",
  enqueuer: {
    api: "PreviewCacheInvalidationEnqueuerApi",
    worker: "PreviewCacheInvalidationEnqueuerWorker",
  },
  actAs: {
    api: "PreviewCacheInvalidationActAsApi",
    worker: "PreviewCacheInvalidationActAsWorker",
  },
} as const;

/**
 * Every logical ID in {@link previewCacheStackResources}. A targetless apply
 * stops declaring all of them, so any recorded row is a resource it removes.
 */
export const previewCacheStackResourceIds = [
  previewCacheStackResources.queue,
  previewCacheStackResources.tasksInvoker,
  previewCacheStackResources.tokenCreator,
  ...Object.values(previewCacheStackResources.enqueuer),
  ...Object.values(previewCacheStackResources.actAs),
];

/**
 * The cache grants on the tasks invoker's own IAM policy. With paired worker
 * invokers the operator owns that account and the manual queues rely on the
 * same grants, so the stack keeps them when it stops declaring them.
 */
export const previewCacheInvokerGrants = [
  previewCacheStackResources.tokenCreator,
  previewCacheStackResources.actAs.api,
  previewCacheStackResources.actAs.worker,
] as const;

/** The object that holds one resource's row in the stack's Alchemy state. */
export const previewStackStateKey = (logicalId: string) =>
  `${previewStackName}/${previewStage}/${logicalId}.json`;
export const previewDatabaseSecret = "workspace-backend-preview-database";
export const previewSigningSecret = "workspace-backend-preview-signing";
export const previewCacheBypassSecret =
  "workspace-backend-preview-vercel-bypass";
export const previewEmailSecret = "workspace-backend-preview-email-api-key";
const previewCapabilitySecret = "workspace-backend-preview-reservation-access";
const previewSealedStateKeysSecret =
  "workspace-backend-preview-checkout-pay-state-keys";
export const previewInvokerOwnerLabel = "workspace-preview-invoker-owner";
export const previewPilotLabel = "workspace-preview-pilot";
export const previewGenerationLabel = "workspace-preview-generation";
export const previewCommitLabel = "workspace-preview-commit";
export const previewNeonBranchLabel = "workspace-preview-neon-branch";
export const previewImageRepository = `${previewRegion}-docker.pkg.dev/${previewProject}/workspace-backend-preview/backend`;

/** The dedicated sandbox secret that holds one preview provider variable. */
const previewSecretName = (variable: string) =>
  `workspace-backend-preview-${variable.toLowerCase().replaceAll("_", "-")}`;

export const previewRoles = [
  "tasks-worker",
  "scheduler-worker",
  "api",
] as const;

const seedImage =
  "gcr.io/cloudrun/hello@sha256:9654ebfdd31387ad4c1b79ca025ce55ed157d55abb29bdd6ec2231f754d8da0e";

const PreviewNumber = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,9}$/)
);
export const PreviewDotyposVariable = Schema.Literals([
  "DOTYPOS_API_URL",
  "DOTYPOS_BRANCH_ID",
  "DOTYPOS_CLIENT_ID",
  "DOTYPOS_CLIENT_SECRET",
  "DOTYPOS_CLOUD_ID",
  "DOTYPOS_EMPLOYEE_ID",
  "DOTYPOS_REFRESH_TOKEN",
]);
const PreviewDotyposVersions = Schema.Record(
  PreviewDotyposVariable,
  PreviewNumber
);
export const PreviewGoogleCalendarVariable = Schema.Literals([
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "GOOGLE_CALENDAR_SALES_ID",
  "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
]);
const PreviewGoogleCalendarVersions = Schema.Record(
  PreviewGoogleCalendarVariable,
  PreviewNumber
);
const PreviewCloudinaryVariable = Schema.Literals([
  "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
]);
const PreviewCloudinaryVersions = Schema.Record(
  PreviewCloudinaryVariable,
  PreviewNumber
);
const PreviewImage = Schema.String.check(
  Schema.makeFilter((value) => {
    const [repository, digest, extra] = value.split("@");
    return (
      repository === previewImageRepository &&
      digest !== undefined &&
      /^sha256:[0-9a-f]{64}$/.test(digest) &&
      extra === undefined
    );
  })
);
const PreviewAccountingSnapshotKey = Schema.Struct({
  keyId: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{2,31}$/)),
  version: PreviewNumber,
});
export const previewRuntimeAccounts = {
  api: `workspace-preview-api-runtime@${previewProject}.iam.gserviceaccount.com`,
  worker: `workspace-preview-worker@${previewProject}.iam.gserviceaccount.com`,
};
const PreviewInvoker = Schema.String.check(
  Schema.isPattern(
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]@deskohub-workspace-sandbox\.iam\.gserviceaccount\.com$/
  )
);
const PreviewWorkerInvokers = Schema.Struct({
  tasks: PreviewInvoker,
  scheduler: PreviewInvoker,
}).check(
  Schema.makeFilter(
    ({ tasks, scheduler }) =>
      new Set([
        tasks,
        scheduler,
        previewRuntimeAccounts.api,
        previewRuntimeAccounts.worker,
      ]).size === 4
  )
);

export const PreviewWorkerProviderInputs = Schema.Struct({
  workerInvokers: PreviewWorkerInvokers,
  signingVersion: PreviewNumber,
  dotyposVersions: PreviewDotyposVersions,
  googleCalendarVersions: PreviewGoogleCalendarVersions,
});

/**
 * The API's pinned keys a paid fulfillment uses on the workers: the sealed
 * state ring of invitee addresses, the accounting snapshot key of the invoice
 * the fulfillment issues, and the reservation access secret that signs the
 * access, invoice and invitation links the API opens.
 */
export const PreviewPaymentFulfillmentKeys = Schema.Struct({
  sealedStateKeysVersion: PreviewNumber,
  accountingSnapshotKey: PreviewAccountingSnapshotKey,
  capabilitySigningVersion: PreviewNumber,
});

/** The dedicated preview Google Calendar secret versions one opt-in pins. */
export const PreviewGoogleCalendarSettings = Schema.Struct({
  googleCalendarVersions: PreviewGoogleCalendarVersions,
});

/** Release switches by PostHog flag key; a preview evaluates none remotely. */
export const PreviewFeatureFlagOverrides = Schema.Record(
  Schema.NonEmptyString,
  Schema.Boolean
);

const previewCandidateFields = {
  pr: PreviewNumber,
  binding: PreviewRuntimeBinding,
  neonBranch: PreviewNeonBranchId,
  image: PreviewImage,
  signingVersion: PreviewNumber,
  publicOrigin: PreviewPublicOrigin,
  emailApiKeyVersion: Schema.optionalKey(PreviewNumber),
  posthogEmailWebhookSigningSecretVersion: Schema.optionalKey(PreviewNumber),
  resendWebhookSecretVersion: Schema.optionalKey(PreviewNumber),
  sealedStateKeysVersion: Schema.optionalKey(PreviewNumber),
  cloudinaryVersions: Schema.optionalKey(PreviewCloudinaryVersions),
  dotyposVersions: Schema.optionalKey(PreviewDotyposVersions),
  accountingSnapshotKey: Schema.optionalKey(PreviewAccountingSnapshotKey),
  workerBaseOrigin: Schema.Literal(previewServiceOrigin("tasks-worker")),
  cacheInvalidation: Schema.optionalKey(
    Schema.Struct({
      bypassVersion: PreviewNumber,
      invokerEmail: PreviewInvoker,
    })
  ),
  workerInvokers: Schema.optionalKey(PreviewWorkerInvokers),
  // Explicit opt-in: workers reuse the API's pinned Dotypos sandbox versions.
  workerProviders: Schema.optionalKey(PreviewGoogleCalendarSettings),
  // Explicit opt-in: the API binds the dedicated Google Calendar versions for
  // synthetic checkout and passes RPC, independently of the workers.
  apiCalendar: Schema.optionalKey(PreviewGoogleCalendarSettings),
  // Explicit opt-in: workers deliver automation units to the dedicated queue.
  automationQueue: Schema.optionalKey(
    Schema.Literal(previewAutomationQueues.manual)
  ),
  // Explicit opt-in: every role delivers paid fulfillment and late payment
  // recovery to their dedicated queues instead of refusing them.
  paymentQueues: Schema.optionalKey(Schema.Literal("enabled")),
  // Explicit opt-in: the API schedules each hold's delayed cleanup on the
  // dedicated queue instead of refusing it.
  holdCleanupQueue: Schema.optionalKey(
    Schema.Literal(previewHoldCleanupQueue.queueId)
  ),
  capabilitySigningVersion: Schema.optionalKey(PreviewNumber),
  // The release switches the preview opens or closes, as its website does.
  featureFlagOverrides: Schema.optionalKey(PreviewFeatureFlagOverrides),
};
const consistentTaskInvoker = Schema.makeFilter(
  (target: {
    readonly workerInvokers?: typeof PreviewWorkerInvokers.Type;
    readonly cacheInvalidation?: { readonly invokerEmail: string };
  }) =>
    !target.workerInvokers ||
    !target.cacheInvalidation ||
    target.workerInvokers.tasks === target.cacheInvalidation.invokerEmail
);
// Worker providers run synthetic automation, so they need paired invokers.
const completeWorkerProviders = Schema.makeFilter(
  (target: {
    readonly workerProviders?: unknown;
    readonly workerInvokers?: unknown;
    readonly dotyposVersions?: unknown;
  }) =>
    !target.workerProviders ||
    (target.workerInvokers !== undefined &&
      target.dotyposVersions !== undefined)
);
// Queued automation runs on the synthetic providers and paired invokers.
const providedAutomationQueue = Schema.makeFilter(
  (target: {
    readonly automationQueue?: unknown;
    readonly workerProviders?: unknown;
  }) => !target.automationQueue || target.workerProviders !== undefined
);
// The workers fulfill paid orders with the synthetic providers, open the
// sealed state and accounting snapshots the API sealed at checkout, and sign
// the reservation links the API opens.
const providedPaymentQueues = Schema.makeFilter(
  (target: {
    readonly paymentQueues?: unknown;
    readonly workerProviders?: unknown;
    readonly sealedStateKeysVersion?: unknown;
    readonly accountingSnapshotKey?: unknown;
    readonly capabilitySigningVersion?: unknown;
  }) =>
    !target.paymentQueues ||
    (target.workerProviders !== undefined &&
      target.sealedStateKeysVersion !== undefined &&
      target.accountingSnapshotKey !== undefined &&
      target.capabilitySigningVersion !== undefined)
);
// The tasks worker cleans up a hold with the synthetic providers, the API's
// checkout keys and the payment queues, since a hold paid before its cleanup
// settles and fulfills the order.
const providedHoldCleanupQueue = Schema.makeFilter(
  (target: {
    readonly holdCleanupQueue?: unknown;
    readonly paymentQueues?: unknown;
  }) => !target.holdCleanupQueue || target.paymentQueues !== undefined
);
// The API and workers read the same dedicated calendars at the same versions.
const sharedGoogleCalendarVersions = Schema.makeFilter(
  (target: {
    readonly workerProviders?: typeof PreviewGoogleCalendarSettings.Type;
    readonly apiCalendar?: typeof PreviewGoogleCalendarSettings.Type;
  }) =>
    !target.workerProviders ||
    !target.apiCalendar ||
    PreviewGoogleCalendarVariable.literals.every(
      (key) =>
        target.workerProviders?.googleCalendarVersions[key] ===
        target.apiCalendar?.googleCalendarVersions[key]
    )
);
export const PreviewCandidate = Schema.Struct(previewCandidateFields).check(
  consistentTaskInvoker,
  completeWorkerProviders,
  providedAutomationQueue,
  providedPaymentQueues,
  providedHoldCleanupQueue,
  sharedGoogleCalendarVersions
);
export const PreviewTarget = Schema.Struct({
  ...previewCandidateFields,
  databaseVersion: PreviewNumber,
  legacySeedRoles: Schema.optionalKey(
    Schema.Array(Schema.Literals(previewRoles))
  ),
}).check(
  consistentTaskInvoker,
  completeWorkerProviders,
  providedAutomationQueue,
  providedPaymentQueues,
  providedHoldCleanupQueue,
  sharedGoogleCalendarVersions
);
export type PreviewTarget = typeof PreviewTarget.Type;

export const previewTasksInvoker = (target: typeof PreviewCandidate.Type) =>
  target.workerInvokers?.tasks ?? target.cacheInvalidation?.invokerEmail;

export const stackManagedTasksInvoker = (
  target: typeof PreviewCandidate.Type
) =>
  target.workerInvokers ? undefined : target.cacheInvalidation?.invokerEmail;

export const previewPilot = (pr: string) => `p${pr}`;

const previewApiMaxInstances = 3;
const previewContainerResources = {
  limits: { memory: "1Gi" },
  cpuIdle: true,
  startupCpuBoost: true,
};

export const previewTargetGeneration = (target: PreviewTarget) =>
  sha256Hex(
    JSON.stringify([
      target.pr,
      previewRuntimeGeneration(target.binding),
      target.neonBranch,
      target.image,
      { databaseVersion: target.databaseVersion, databaseRoles: previewRoles },
      target.signingVersion,
      target.workerBaseOrigin,
      target.publicOrigin,
      target.emailApiKeyVersion,
      previewApiMaxInstances,
      previewContainerResources,
      ...(target.cacheInvalidation
        ? [
            {
              frontendOrigin: target.publicOrigin,
              ...target.cacheInvalidation,
              // Revisions created before every role named the cache queue
              // cannot be reused.
              cacheQueueRoles: previewRoles,
            },
          ]
        : []),
      ...(target.workerInvokers ? [target.workerInvokers] : []),
      ...(target.capabilitySigningVersion
        ? [target.capabilitySigningVersion]
        : []),
      ...(target.workerProviders
        ? [{ workerProviders: target.workerProviders }]
        : []),
      ...(target.automationQueue
        ? [{ automationQueue: target.automationQueue }]
        : []),
      ...(target.apiCalendar ? [{ apiCalendar: target.apiCalendar }] : []),
      ...(target.paymentQueues
        ? [
            {
              paymentQueues: previewPaymentQueues,
              // Revisions created before workers received checkout keys cannot be reused.
              fulfillmentKeyRoles: previewRoles,
              // Nor can those created before workers signed reservation links.
              reservationAccessRoles: previewRoles,
            },
          ]
        : []),
      ...(target.holdCleanupQueue
        ? [{ holdCleanupQueue: target.holdCleanupQueue }]
        : []),
      ...(target.featureFlagOverrides
        ? [{ featureFlagOverrides: target.featureFlagOverrides }]
        : []),
      ...previewApiSecretEnvironment(target),
      ...previewAccountingKeyEnvironment(target),
    ])
  ).slice(0, 32);

export const legacyPreviewSeedRevision = (role: PreviewRole) =>
  `${previewServices[role]}-seed`;

export const previewSeedRevision = (
  role: PreviewRole,
  target?: PreviewTarget
) =>
  target?.legacySeedRoles?.includes(role)
    ? legacyPreviewSeedRevision(role)
    : `${previewServices[role]}-seed-v2`;

export const previewRevision = (role: PreviewRole, target: PreviewTarget) =>
  `${previewServices[role]}-${previewWorkerTag(target)}`;

export const previewWorkerTag = (target: PreviewTarget) =>
  `g-${previewTargetGeneration(target).slice(0, 16)}`;

export const previewTrafficTag = (role: PreviewRole, target: PreviewTarget) =>
  role === "api" ? target.binding.branchTag : previewWorkerTag(target);

const secretEnvironment = (name: string, secret: string, version: string) => ({
  name,
  valueSource: { secretKeyRef: { secret, version } },
});

const previewWebhookSecrets = (
  target: Pick<
    PreviewTarget,
    "resendWebhookSecretVersion" | "posthogEmailWebhookSigningSecretVersion"
  >
) =>
  [
    [
      "RESEND_WEBHOOK_SECRET",
      "workspace-backend-preview-resend-webhook-secret",
      target.resendWebhookSecretVersion,
    ],
    [
      "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
      "workspace-backend-preview-posthog-email-webhook-signing-secret",
      target.posthogEmailWebhookSigningSecretVersion,
    ],
  ] as const;

/**
 * The dedicated reservation access secret binding at a pinned version. An
 * undefined version means the role must not carry the variable.
 */
export const previewReservationAccessSecret = <
  Version extends string | undefined,
>(
  version: Version
) =>
  [
    "RESERVATION_ACCESS_TOKEN_SECRET",
    previewCapabilitySecret,
    version,
  ] as const;

/** The variable prefix of every accounting snapshot key. */
export const previewAccountingKeyPrefix = "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_";

const previewAccountingKeySecret = (
  key: typeof PreviewAccountingSnapshotKey.Type
) =>
  [
    `${previewAccountingKeyPrefix}${key.keyId}`,
    `workspace-backend-preview-accounting-snapshot-key-${key.keyId.toLowerCase().replaceAll("_", "-")}`,
    key.version,
  ] as const;

const previewAccountingKeyEnvironment = (
  target: Pick<PreviewTarget, "accountingSnapshotKey">
) =>
  target.accountingSnapshotKey
    ? [
        {
          name: "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
          value: target.accountingSnapshotKey.keyId,
        },
      ]
    : [];

const previewDotyposSecrets = (
  target: Pick<PreviewTarget, "dotyposVersions">,
  enabled = true
) =>
  PreviewDotyposVariable.literals.map(
    (key) =>
      [
        key,
        previewSecretName(key),
        enabled ? target.dotyposVersions?.[key] : undefined,
      ] as const
  );

/** The automation queue a role publishes to; only workers ever carry one. */
export const previewAutomationQueue = (
  role: PreviewRole,
  target: Pick<PreviewTarget, "automationQueue">
) => (role === "api" ? undefined : target.automationQueue);

/**
 * The dedicated queue variables each role is checked for. An undefined queue
 * means the role must not carry the variable. Every role may settle a
 * payment; only the API books and retries holds, so only it schedules their
 * cleanup.
 */
export const previewTopicQueueEnvironment = (
  role: PreviewRole,
  target: Pick<PreviewTarget, "paymentQueues" | "holdCleanupQueue">
) => [
  ...Object.values(previewPaymentQueues).map(({ variable, queueId }) => ({
    name: variable,
    value: target.paymentQueues ? queueId : undefined,
  })),
  {
    name: previewHoldCleanupQueue.variable,
    value: role === "api" ? target.holdCleanupQueue : undefined,
  },
];

/**
 * The cache invalidation queue setting every role is checked for. Each role
 * publishes cache invalidations, and names the queue only on the approved
 * cache invalidation opt-in; without it the role must not carry the variable.
 */
export const previewCacheInvalidationQueueEnvironment = (
  target: Pick<PreviewTarget, "cacheInvalidation">
) => ({
  name: previewCacheInvalidationQueue.variable,
  value: target.cacheInvalidation
    ? previewCacheInvalidationQueue.queueId
    : undefined,
});

/**
 * The keys a worker fulfills paid orders with: the API's pinned versions, on
 * the payment queue opt-in only, which needs the worker providers.
 */
export const previewWorkerFulfillmentKeys = (
  role: PreviewRole,
  target: Pick<
    PreviewTarget,
    | "paymentQueues"
    | "workerProviders"
    | "sealedStateKeysVersion"
    | "accountingSnapshotKey"
    | "capabilitySigningVersion"
  >
) =>
  role !== "api" && target.paymentQueues && target.workerProviders
    ? {
        sealedStateKeysVersion: target.sealedStateKeysVersion,
        accountingSnapshotKey: target.accountingSnapshotKey,
        capabilitySigningVersion: target.capabilitySigningVersion,
      }
    : undefined;

/**
 * Provider secrets each role is checked for. An undefined version means the
 * role must not carry the variable. Workers get them only on the worker
 * provider opt-in, and the fulfillment keys only on the payment queue
 * opt-in; the API gets Google Calendar only on its own opt-in.
 */
export const previewProviderSecrets = (
  role: PreviewRole,
  target: Omit<PreviewTarget, "databaseVersion">
) => {
  const providers = role === "api" ? undefined : target.workerProviders;
  const calendar = role === "api" ? target.apiCalendar : providers;
  const fulfillment = previewWorkerFulfillmentKeys(role, target);
  return [
    ...(role === "api"
      ? []
      : [
          [
            "BETTER_AUTH_SECRETS",
            previewSigningSecret,
            providers && target.signingVersion,
          ] as const,
          ...previewDotyposSecrets(target, Boolean(providers)),
          [
            "CHECKOUT_PAY_STATE_KEYS",
            previewSealedStateKeysSecret,
            fulfillment?.sealedStateKeysVersion,
          ] as const,
          previewReservationAccessSecret(fulfillment?.capabilitySigningVersion),
          ...Option.match(
            Option.fromUndefinedOr(target.accountingSnapshotKey),
            {
              onNone: () => [],
              onSome: (key) => {
                const [name, secret] = previewAccountingKeySecret(key);
                return [
                  [
                    name,
                    secret,
                    fulfillment?.accountingSnapshotKey?.version,
                  ] as const,
                ];
              },
            }
          ),
        ]),
    ...PreviewGoogleCalendarVariable.literals.map(
      (key) =>
        [
          key,
          previewSecretName(key),
          calendar?.googleCalendarVersions[key],
        ] as const
    ),
  ];
};

export const previewApiSecrets = (
  target: Omit<PreviewTarget, "databaseVersion">
) => [
  ...previewWebhookSecrets(target),
  ...Option.match(Option.fromUndefinedOr(target.accountingSnapshotKey), {
    onNone: () => [],
    onSome: (key) => [previewAccountingKeySecret(key)],
  }),
  [
    "CHECKOUT_PAY_STATE_KEYS",
    previewSealedStateKeysSecret,
    target.sealedStateKeysVersion,
  ] as const,
  ...PreviewCloudinaryVariable.literals.map(
    (key) =>
      [key, previewSecretName(key), target.cloudinaryVersions?.[key]] as const
  ),
  ...previewDotyposSecrets(target),
];

const previewProviderEnvironment = (
  role: PreviewRole,
  target: PreviewTarget
) => {
  const secrets = previewProviderSecrets(role, target).flatMap(
    ([name, secret, version]) =>
      version ? [secretEnvironment(name, secret, version)] : []
  );
  // The API sets its own public origin; workers carry one only with providers.
  if (role === "api") return secrets;
  const fulfillment = previewWorkerFulfillmentKeys(role, target);
  return target.workerProviders
    ? [
        { name: "WORKSPACE_PUBLIC_ORIGIN", value: target.publicOrigin },
        ...(fulfillment ? previewAccountingKeyEnvironment(fulfillment) : []),
        ...secrets,
      ]
    : [];
};

const previewApiSecretEnvironment = (target: PreviewTarget) =>
  previewApiSecrets(target).flatMap(([name, secret, version]) =>
    version ? [secretEnvironment(name, secret, version)] : []
  );

const targetEnvironment = (role: PreviewRole, target: PreviewTarget) => [
  { name: "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID", value: "fixture-ek1" },
  { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
  { name: "WORKSPACE_SERVICE_ROLE", value: role },
  secretEnvironment(
    "DATABASE_URL",
    previewDatabaseSecret,
    target.databaseVersion
  ),
  { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: target.binding.commitSha },
  {
    name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
    value: target.binding.deploymentId,
  },
  { name: "WORKSPACE_PREVIEW_BRANCH_TAG", value: target.binding.branchTag },
  { name: "WORKSPACE_PREVIEW_NEON_BRANCH_ID", value: target.neonBranch },
  {
    name: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    value: target.binding.databaseEndpoint,
  },
  {
    name: "WORKSPACE_PREVIEW_DATABASE_VERSION",
    value: target.databaseVersion,
  },
  {
    name: "WORKSPACE_PREVIEW_SIGNING_VERSION",
    value: target.signingVersion,
  },
  {
    name: "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    value: taggedCloudRunOrigin(
      target.workerBaseOrigin,
      previewWorkerTag(target)
    ),
  },
  ...(target.featureFlagOverrides
    ? [
        {
          name: "POSTHOG_FEATURE_FLAG_OVERRIDES",
          value: JSON.stringify(target.featureFlagOverrides),
        },
      ]
    : []),
  ...(target.workerInvokers || target.cacheInvalidation
    ? [
        { name: "WORKSPACE_TASKS_PROJECT_ID", value: previewProject },
        { name: "WORKSPACE_TASKS_LOCATION", value: previewRegion },
        { name: "WORKSPACE_TASKS_AUDIENCE", value: target.workerBaseOrigin },
        {
          name: "WORKSPACE_TASKS_INVOKER_EMAIL",
          value: previewTasksInvoker(target),
        },
      ]
    : []),
  ...(role === "scheduler-worker" && target.workerInvokers
    ? [
        {
          name: "WORKSPACE_SCHEDULER_AUDIENCE",
          value: previewServiceOrigin(role),
        },
        {
          name: "WORKSPACE_SCHEDULER_INVOKER_EMAIL",
          value: target.workerInvokers.scheduler,
        },
      ]
    : []),
  ...(role === "tasks-worker" && target.cacheInvalidation
    ? [
        {
          name: "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN",
          value: target.publicOrigin,
        },
        secretEnvironment(
          "VERCEL_AUTOMATION_BYPASS_SECRET",
          previewCacheBypassSecret,
          target.cacheInvalidation.bypassVersion
        ),
      ]
    : []),
  ...previewProviderEnvironment(role, target),
  ...(previewAutomationQueue(role, target)
    ? [
        {
          name: "WORKSPACE_AUTOMATION_TASKS_QUEUE_ID",
          value: previewAutomationQueue(role, target),
        },
      ]
    : []),
  ...previewTopicQueueEnvironment(role, target).filter(
    (variable) => variable.value !== undefined
  ),
  ...(target.cacheInvalidation
    ? [previewCacheInvalidationQueueEnvironment(target)]
    : []),
  ...(role === "api" && target.capabilitySigningVersion
    ? [
        secretEnvironment(
          ...previewReservationAccessSecret(target.capabilitySigningVersion)
        ),
      ]
    : []),
  ...(role === "api"
    ? [
        { name: "WORKSPACE_PUBLIC_ORIGIN", value: target.publicOrigin },
        ...previewApiSecretEnvironment(target),
        ...previewAccountingKeyEnvironment(target),
        ...(target.emailApiKeyVersion
          ? [
              secretEnvironment(
                "EMAIL_API_KEY",
                previewEmailSecret,
                target.emailApiKeyVersion
              ),
            ]
          : []),
        secretEnvironment(
          "BETTER_AUTH_SECRETS",
          previewSigningSecret,
          target.signingVersion
        ),
      ]
    : []),
];

const trafficFor = (revision: string, percent: number, tag?: string) => ({
  type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
  revision,
  percent,
  tag,
});

export const previewServiceProps = (
  role: PreviewRole,
  target?: PreviewTarget
) => {
  const serviceId = previewServices[role];
  const maxInstanceCount = role === "api" ? previewApiMaxInstances : 1;
  const seed = previewSeedRevision(role, target);
  const labels: Record<string, string> = target
    ? {
        [previewPilotLabel]: previewPilot(target.pr),
        [previewGenerationLabel]: previewTargetGeneration(target),
        [previewCommitLabel]: target.binding.commitSha,
        [previewNeonBranchLabel]: target.neonBranch,
      }
    : {};
  if (target?.workerInvokers) {
    labels[previewInvokerOwnerLabel] = "operator";
  }
  return {
    serviceId,
    location: previewRegion,
    ingress: "INGRESS_TRAFFIC_ALL",
    invokerIamDisabled: false,
    labels,
    scaling: { minInstanceCount: 0, maxInstanceCount },
    template: {
      revision: target ? previewRevision(role, target) : seed,
      labels,
      serviceAccount:
        role === "api"
          ? previewRuntimeAccounts.api
          : previewRuntimeAccounts.worker,
      scaling: {
        minInstanceCount: 0,
        maxInstanceCount: target ? maxInstanceCount : 1,
      },
      timeout: "60s",
      containers: [
        {
          image: target?.image ?? seedImage,
          env: target ? targetEnvironment(role, target) : [],
          ports: [{ containerPort: 8080 }],
          resources: previewContainerResources,
          startupProbe: target
            ? { httpGet: { path: "/healthz", port: 8080 } }
            : undefined,
        },
      ],
    },
    traffic: [
      trafficFor(seed, 100),
      ...(target
        ? [
            trafficFor(
              previewRevision(role, target),
              0,
              previewTrafficTag(role, target)
            ),
          ]
        : []),
    ],
  } satisfies ServiceProps;
};
