import { fileURLToPath } from "node:url";
import {
  PreviewCommitSha,
  PreviewNeonBranchId,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { flow } from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  canResumePreviewSeed,
  legacySeedRolesFrom,
  type PreviewCacheQueueOwner,
  PreviewInvokerPolicy,
  PreviewQueueReadback,
  PreviewServiceReadback,
  type PreviewSnapshot,
  PreviewStackStateRow,
  previewCacheQueue,
  previewCacheQueueOwner,
  previewManualQueues,
  previewQueueName,
  previewQueuesToDrain,
  previewSnapshotFence,
  previewStackQueues,
  requireOwnedServices,
  requirePreviewCacheGrantRetention,
  requirePreviewCacheQueueOwner,
  requirePreviewInvokerPolicy,
  requirePreviewManualQueue,
  requirePreviewTasksInvokerUsers,
  requireTaskInvokerOwnership,
  resolvePreviewServiceOrigin,
  verifyPreviewRouting,
  versionFromAppliedCandidate,
} from "../src/preview/preview-deployment";
import {
  PreviewCandidate,
  PreviewDotyposVariable,
  PreviewFeatureFlagOverrides,
  PreviewGoogleCalendarSettings,
  PreviewGoogleCalendarVariable,
  PreviewPaymentFulfillmentKeys,
  type PreviewRole,
  PreviewTarget,
  PreviewWorkerProviderInputs,
  previewAutomationQueues,
  previewCacheInvokerGrants,
  previewCacheStackResourceIds,
  previewCacheStackResources,
  previewDatabaseSecret,
  previewHoldCleanupQueue,
  previewImageRepository,
  previewProject,
  previewRegion,
  previewRevision,
  previewRoles,
  previewServices,
  previewStackStateKey,
  previewStage,
  previewStateBucket,
  previewWorkerTag,
} from "../src/preview/preview-services";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const alchemy = fileURLToPath(
  new URL("../node_modules/.bin/alchemy", import.meta.url)
);
const servicesUrl = `https://run.googleapis.com/v2/projects/${previewProject}/locations/${previewRegion}/services`;
const repositoryUrl = "https://api.github.com/repos/Deskohub/deskohub-site";

const Pilot = Schema.Struct({
  pr: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
  sha: PreviewCommitSha,
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  neonBranch: PreviewNeonBranchId,
});
type Pilot = typeof Pilot.Type;
type PreviewRequest = (url: string, options: RequestInit) => Promise<Response>;

const Pull = Schema.Struct({
  state: Schema.Literals(["open", "closed"]),
  draft: Schema.Boolean,
  head: Schema.Struct({
    ref: Schema.String,
    sha: PreviewCommitSha,
    repo: Schema.Struct({ id: Schema.Literal(1015951989) }),
  }),
});

const ServiceList = Schema.Struct({
  services: Schema.optional(
    Schema.Array(
      Schema.Struct({
        trafficStatuses: Schema.optional(
          Schema.Array(
            Schema.Struct({
              tag: Schema.optional(Schema.String),
            })
          )
        ),
      })
    )
  ),
  nextPageToken: Schema.optional(Schema.String),
});

const SecretVersions = Schema.Array(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/\/versions\/[1-9][0-9]*$/)),
    state: Schema.Literals(["ENABLED", "DISABLED", "DESTROYED"]),
  })
);

const RegistryImages = Schema.Array(
  Schema.Struct({
    version: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/)),
  })
);

const parse = <S extends Schema.Decoder<unknown, never>>(
  schema: S,
  message: string
) =>
  flow(
    Schema.decodeUnknownOption(schema),
    Option.getOrThrowWith(() => new Error(message))
  );

const authenticatedRequest = (
  url: string,
  token: string,
  request: PreviewRequest = fetch,
  method = "GET"
) =>
  request(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "Deskohub-Workspace-Backend-Preview",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });

export const checkPilotHead = async (
  pilot: Pilot,
  state: "open" | "closed",
  request: PreviewRequest,
  token: string | undefined
) => {
  if (!token) {
    throw new Error("GitHub read credentials are required for the pilot fence");
  }
  const response = await authenticatedRequest(
    `${repositoryUrl}/pulls/${pilot.pr}`,
    token,
    request
  );
  if (!response.ok) {
    throw new Error("Could not verify the pilot pull request");
  }
  const pull = parse(
    Pull,
    "Pilot pull request is not internal"
  )(await response.json());
  if (
    pull.state !== state ||
    (state === "open" && pull.draft) ||
    pull.head.ref !== pilot.ref ||
    pull.head.sha !== pilot.sha
  ) {
    throw new Error("Pilot pull request moved or changed state");
  }
};

const providerVersions = (
  env: NodeJS.ProcessEnv,
  variables: readonly string[]
) =>
  Object.fromEntries(
    variables.map((name) => [name, env[`PREVIEW_${name}_VERSION`] || undefined])
  );

/** A protected opt-in is either unset or exactly `enabled`. */
const isEnabled = (value: string | undefined, message: string) => {
  if (!value) return false;
  if (value !== "enabled") throw new Error(message);
  return true;
};

const googleCalendarVersionsOf = (env: NodeJS.ProcessEnv) =>
  providerVersions(env, PreviewGoogleCalendarVariable.literals);

/**
 * The API binds the dedicated preview Google Calendar versions only on its own
 * protected opt-in. It needs no worker providers, Dotypos or worker invokers.
 */
export const previewApiCalendarSettings = (env: NodeJS.ProcessEnv) => {
  if (
    !isEnabled(env.PREVIEW_API_CALENDAR, "Invalid preview API Calendar opt-in")
  ) {
    return undefined;
  }
  return parse(
    PreviewGoogleCalendarSettings,
    "The preview API Calendar opt-in requires every Google Calendar version"
  )({ googleCalendarVersions: googleCalendarVersionsOf(env) });
};

/**
 * Worker provider configuration is a separate protected opt-in. Existing
 * API-only and cache pilots keep providers off even with Dotypos versions set.
 */
export const previewWorkerProviderSettings = (env: NodeJS.ProcessEnv) => {
  const googleCalendarVersions = googleCalendarVersionsOf(env);
  if (
    !isEnabled(
      env.PREVIEW_WORKER_PROVIDERS,
      "Invalid preview worker provider opt-in"
    )
  ) {
    if (
      Object.values(googleCalendarVersions).some(Boolean) &&
      !previewApiCalendarSettings(env)
    ) {
      throw new Error(
        "Preview Google Calendar versions require the worker provider or API Calendar opt-in"
      );
    }
    return undefined;
  }
  const inputs = parse(
    PreviewWorkerProviderInputs,
    "Preview worker providers require every Google Calendar and Dotypos version, a signing version and both worker invokers"
  )({
    googleCalendarVersions,
    signingVersion: env.PREVIEW_SIGNING_SECRET_VERSION,
    dotyposVersions: providerVersions(env, PreviewDotyposVariable.literals),
    workerInvokers: {
      tasks: env.PREVIEW_TASKS_INVOKER_EMAIL,
      scheduler: env.PREVIEW_SCHEDULER_INVOKER_EMAIL,
    },
  });
  return { googleCalendarVersions: inputs.googleCalendarVersions };
};

/**
 * Queued automation is a separate protected opt-in on top of the worker
 * providers. It names the one operator-provisioned manual queue.
 */
export const previewAutomationQueueSettings = (env: NodeJS.ProcessEnv) => {
  const queue = env.PREVIEW_AUTOMATION_QUEUE || undefined;
  if (queue === undefined) {
    return undefined;
  }
  if (queue !== previewAutomationQueues.manual) {
    throw new Error("Invalid preview automation queue");
  }
  if (!previewWorkerProviderSettings(env)) {
    throw new Error(
      "The preview automation queue requires the worker provider opt-in"
    );
  }
  return queue;
};

/**
 * Queued paid fulfillment and late payment recovery are a separate protected
 * opt-in on top of the worker providers, which the workers fulfill with. The
 * workers also open what the API sealed at checkout and sign the reservation
 * links the API opens, so the opt-in needs the API's pinned sealed-state,
 * accounting snapshot key and reservation access secret versions.
 */
export const previewPaymentQueueSettings = (env: NodeJS.ProcessEnv) => {
  if (
    !isEnabled(
      env.PREVIEW_PAYMENT_QUEUES,
      "Invalid preview payment queue opt-in"
    )
  ) {
    return undefined;
  }
  if (!previewWorkerProviderSettings(env)) {
    throw new Error(
      "The preview payment queues require the worker provider opt-in"
    );
  }
  parse(
    PreviewPaymentFulfillmentKeys,
    "The preview payment queues require the checkout sealed-state version, the accounting snapshot key ID and version, and the reservation access secret version"
  )({
    sealedStateKeysVersion: env.PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION,
    accountingSnapshotKey: {
      keyId: env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID,
      version: env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION,
    },
    capabilitySigningVersion: env.PREVIEW_CAPABILITY_SIGNING_VERSION,
  });
  return "enabled" as const;
};

/**
 * The delayed reservation hold cleanup is a separate protected opt-in that
 * names the one operator-provisioned manual queue. It builds on the payment
 * queues: the tasks worker cleans up with the synthetic providers and the
 * API's checkout keys, and settles a hold paid before its cleanup.
 */
export const previewHoldCleanupQueueSettings = (env: NodeJS.ProcessEnv) => {
  const queue = env.PREVIEW_HOLD_CLEANUP_QUEUE || undefined;
  if (queue === undefined) {
    return undefined;
  }
  if (queue !== previewHoldCleanupQueue.queueId) {
    throw new Error("Invalid preview hold cleanup queue");
  }
  if (!previewPaymentQueueSettings(env)) {
    throw new Error(
      "The preview hold cleanup queue requires the payment queue opt-in"
    );
  }
  return queue;
};

/**
 * The release switches the pilot backend opens or closes: the JSON map its
 * website reads as `POSTHOG_FEATURE_FLAG_OVERRIDES`. A backend without one
 * keeps every switch closed, since previews never ask PostHog.
 */
export const previewFeatureFlagOverrideSettings = (env: NodeJS.ProcessEnv) => {
  const overrides = env.PREVIEW_FEATURE_FLAG_OVERRIDES || undefined;
  if (overrides === undefined) return undefined;
  return parse(
    Schema.fromJsonString(PreviewFeatureFlagOverrides),
    "The preview feature flag overrides must be a JSON object of booleans"
  )(overrides);
};

/** The protected opt-ins one deploy applies, validated together. */
const previewOptInSettings = (env: NodeJS.ProcessEnv) => ({
  apiCalendar: previewApiCalendarSettings(env),
  workerProviders: previewWorkerProviderSettings(env),
  automationQueue: previewAutomationQueueSettings(env),
  paymentQueues: previewPaymentQueueSettings(env),
  holdCleanupQueue: previewHoldCleanupQueueSettings(env),
  featureFlagOverrides: previewFeatureFlagOverrideSettings(env),
});

/** Validate every protected opt-in before the branch lease and publication. */
export const checkPreviewOptIns = (env: NodeJS.ProcessEnv) => {
  previewOptInSettings(env);
};

/** Values the deploy derives from the approved pilot and its own readbacks. */
type PreviewCandidateIdentity = {
  readonly pilot: Pilot;
  readonly workerBaseOrigin: string;
  readonly databaseEndpoint: string | undefined;
};

/** A setting group is present once any of its values is set. */
const anySet = <T extends Record<string, string | undefined>>(values: T) =>
  Object.values(values).some(Boolean) ? values : undefined;

/** An optional key the candidate carries only when its setting is present. */
const optional = <V>(
  key: keyof typeof PreviewCandidate.Type,
  value: V | undefined | ""
) => (value ? { [key]: value } : {});

/**
 * Decode the deploy candidate from the workflow environment. The pilot
 * identity, worker base origin and database fingerprint come from the caller,
 * never from the environment, and the opt-ins reuse the preflight validation.
 */
export const previewCandidateFrom = (
  env: NodeJS.ProcessEnv,
  { pilot, workerBaseOrigin, databaseEndpoint }: PreviewCandidateIdentity
) => {
  const {
    apiCalendar,
    workerProviders,
    automationQueue,
    paymentQueues,
    holdCleanupQueue,
    featureFlagOverrides,
  } = previewOptInSettings(env);
  return parse(
    PreviewCandidate,
    "The preview candidate is missing an approved image, deployment or database binding"
  )({
    pr: pilot.pr,
    binding: {
      commitSha: pilot.sha,
      deploymentId: env.VERCEL_DEPLOYMENT_ID,
      branchTag: previewBackendBranchTag(pilot.ref),
      databaseEndpoint,
    },
    neonBranch: pilot.neonBranch,
    image: env.IMAGE_REF,
    signingVersion: env.PREVIEW_SIGNING_SECRET_VERSION,
    publicOrigin: env.PREVIEW_PUBLIC_ORIGIN,
    workerBaseOrigin,
    ...optional(
      "workerInvokers",
      anySet({
        tasks: env.PREVIEW_TASKS_INVOKER_EMAIL,
        scheduler: env.PREVIEW_SCHEDULER_INVOKER_EMAIL,
      })
    ),
    ...optional(
      "cacheInvalidation",
      anySet({
        bypassVersion: env.PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION,
        invokerEmail: env.PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL,
      })
    ),
    ...optional(
      "capabilitySigningVersion",
      env.PREVIEW_CAPABILITY_SIGNING_VERSION
    ),
    ...optional("emailApiKeyVersion", env.PREVIEW_EMAIL_API_KEY_VERSION),
    ...optional(
      "resendWebhookSecretVersion",
      env.PREVIEW_RESEND_WEBHOOK_SECRET_VERSION
    ),
    ...optional(
      "posthogEmailWebhookSigningSecretVersion",
      env.PREVIEW_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION
    ),
    ...optional(
      "sealedStateKeysVersion",
      env.PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION
    ),
    ...optional(
      "cloudinaryVersions",
      anySet({
        NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME:
          env.PREVIEW_CLOUDINARY_CLOUD_NAME_VERSION || undefined,
        CLOUDINARY_API_KEY: env.PREVIEW_CLOUDINARY_API_KEY_VERSION || undefined,
        CLOUDINARY_API_SECRET:
          env.PREVIEW_CLOUDINARY_API_SECRET_VERSION || undefined,
      })
    ),
    ...optional(
      "dotyposVersions",
      anySet(providerVersions(env, PreviewDotyposVariable.literals))
    ),
    ...optional("workerProviders", workerProviders),
    ...optional("apiCalendar", apiCalendar),
    ...optional("automationQueue", automationQueue),
    ...optional("paymentQueues", paymentQueues),
    ...optional("holdCleanupQueue", holdCleanupQueue),
    ...optional("featureFlagOverrides", featureFlagOverrides),
    ...optional(
      "accountingSnapshotKey",
      anySet({
        keyId: env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID,
        version: env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION,
      })
    ),
  });
};

/** A command the runner starts in the package root. */
export type PreviewCommand = {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly input: string | undefined;
};

/** The environment, HTTP client and command runner deploy and cleanup use. */
export type PreviewRuntime = {
  readonly env: NodeJS.ProcessEnv;
  readonly request: PreviewRequest;
  /** Runs a command and returns its exit code and standard output. */
  readonly spawn: (
    command: PreviewCommand
  ) => Promise<{ readonly exitCode: number; readonly stdout: string }>;
};

const spawnCommand: PreviewRuntime["spawn"] = async ({ args, env, input }) => {
  const child = Bun.spawn([...args], {
    cwd: packageRoot,
    env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [exitCode, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  return { exitCode, stdout };
};

const processRuntime: PreviewRuntime = {
  env: process.env,
  request: fetch,
  spawn: spawnCommand,
};

const googleRead = async (
  runtime: PreviewRuntime,
  url: string,
  method?: "POST"
) => {
  const token = runtime.env.GOOGLE_ACCESS_TOKEN;
  if (!token || runtime.env.GOOGLE_PROJECT_ID !== previewProject) {
    throw new Error(
      "Preview Google Cloud credentials are missing or target another project"
    );
  }
  return authenticatedRequest(url, token, runtime.request, method);
};

const cloudRunRead = (runtime: PreviewRuntime, path: string) =>
  googleRead(runtime, `${servicesUrl}${path}`);

const PendingTasks = Schema.Struct({
  tasks: Schema.optional(Schema.Array(Schema.Unknown)),
  nextPageToken: Schema.optional(Schema.String),
});

const readGoogle = async <S extends Schema.Decoder<unknown, never>>(
  runtime: PreviewRuntime,
  schema: S,
  url: string,
  message: string,
  method?: "POST"
) => {
  const response = await googleRead(runtime, url, method);
  if (!response.ok) {
    throw new Error(message);
  }
  return parse(schema, message)(await response.json());
};

/** The stack creates the cache queue during apply. Check its grants afterwards. */
const checkManualQueues = async (
  runtime: PreviewRuntime,
  target: typeof PreviewCandidate.Type,
  phase: "before" | "after"
) => {
  const queues = [...previewManualQueues(target)];
  if (phase === "after" && target.cacheInvalidation)
    queues.push(previewCacheQueue);
  const invoker =
    target.workerInvokers?.tasks ?? target.cacheInvalidation?.invokerEmail;
  if (queues.length === 0 || !invoker) return;
  const [invokerPolicy] = await Promise.all([
    readGoogle(
      runtime,
      PreviewInvokerPolicy,
      `https://iam.googleapis.com/v1/projects/${previewProject}/serviceAccounts/${invoker}:getIamPolicy`,
      "Could not read the preview tasks invoker policy",
      "POST"
    ),
    ...queues.map(async (manual) => {
      const queueUrl = `https://cloudtasks.googleapis.com/v2/${previewQueueName(manual.queueId)}`;
      const [queue, policy] = await Promise.all([
        readGoogle(
          runtime,
          PreviewQueueReadback,
          queueUrl,
          `Could not read the approved manual preview ${manual.purpose} queue`
        ),
        readGoogle(
          runtime,
          PreviewInvokerPolicy,
          `${queueUrl}:getIamPolicy`,
          `Could not read the manual preview ${manual.purpose} queue policy`,
          "POST"
        ),
      ]);
      requirePreviewManualQueue(manual, queue, policy);
    }),
  ]);
  requirePreviewTasksInvokerUsers(queues, invokerPolicy);
};

/** Read one queue, or nothing when it does not exist. */
const readQueue = async (runtime: PreviewRuntime, queueId: string) => {
  const response = await googleRead(
    runtime,
    `https://cloudtasks.googleapis.com/v2/${previewQueueName(queueId)}`
  );
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error("Could not read a preview queue");
  }
  return parse(
    PreviewQueueReadback,
    "Invalid preview queue readback"
  )(await response.json());
};

/** Read the stack's Alchemy state row for one resource, if it has one. */
const readStackRow = async (runtime: PreviewRuntime, logicalId: string) => {
  const response = await googleRead(
    runtime,
    `https://storage.googleapis.com/storage/v1/b/${previewStateBucket}/o/${encodeURIComponent(previewStackStateKey(logicalId))}?alt=media`
  );
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error("Could not read the backend preview stack state");
  }
  return parse(
    PreviewStackStateRow,
    "Invalid backend preview stack state"
  )(await response.json());
};

const readCacheQueueOwner = async (runtime: PreviewRuntime) => {
  const [row, queue] = await Promise.all([
    readStackRow(runtime, previewCacheStackResources.queue),
    readQueue(runtime, previewCacheQueue.queueId),
  ]);
  return previewCacheQueueOwner(row, queue !== undefined);
};

/** The recorded stack state rows among `logicalIds`, by logical ID. */
const readStackRows = async (
  runtime: PreviewRuntime,
  logicalIds: readonly string[]
) =>
  new Map(
    (
      await Promise.all(
        logicalIds.map(
          async (id) => [id, await readStackRow(runtime, id)] as const
        )
      )
    ).flatMap(([id, row]) => (row ? [[id, row] as const] : []))
  );

const readCacheInvokerGrantRows = (runtime: PreviewRuntime) =>
  readStackRows(runtime, [
    ...previewCacheInvokerGrants,
    previewCacheStackResources.tasksInvoker,
  ]);

const checkCacheQueueRemoved = async (
  runtime: PreviewRuntime,
  owner: PreviewCacheQueueOwner
) => {
  if (
    owner === "stack" &&
    (await readQueue(runtime, previewCacheQueue.queueId))
  ) {
    throw new Error("The preview cache invalidation queue was left behind");
  }
};

// Tasks of a replaced generation would target its removed worker tag.
const checkQueuesDrained = async (
  runtime: PreviewRuntime,
  queueIds: readonly string[]
) => {
  await Promise.all(
    queueIds.map(async (queueId) => {
      const pending = await readGoogle(
        runtime,
        PendingTasks,
        `https://cloudtasks.googleapis.com/v2/${previewQueueName(queueId)}/tasks?pageSize=1`,
        "Could not check a manual preview queue has drained"
      );
      requireDrainedQueuePage(pending);
    })
  );
};

export const requireDrainedQueuePage = (pending: typeof PendingTasks.Type) => {
  if (pending.tasks?.length || pending.nextPageToken) {
    throw new Error("A manual preview queue has not drained");
  }
};

const checkPrivateServices = async (
  runtime: PreviewRuntime,
  target?: typeof PreviewCandidate.Type,
  previous?: PreviewSnapshot
) => {
  await Promise.all(
    previewRoles.map(async (role) => {
      const response = await cloudRunRead(
        runtime,
        `/${previewServices[role]}:getIamPolicy`
      );
      if (!response.ok)
        throw new Error(`Could not verify the ${role} preview invoker policy`);
      const policy = parse(
        PreviewInvokerPolicy,
        "Invalid preview invoker policy"
      )(await response.json());
      requirePreviewInvokerPolicy(role, policy, target?.workerInvokers);
      if (role === "tasks-worker" && target && previous) {
        requireTaskInvokerOwnership(previous, target, policy);
      }
    })
  );
};

const readService = async (runtime: PreviewRuntime, role: PreviewRole) => {
  const response = await cloudRunRead(runtime, `/${previewServices[role]}`);
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`Could not read the ${role} preview service`);
  }
  return parse(
    PreviewServiceReadback,
    "Invalid preview service readback"
  )(await response.json());
};

const readSnapshot = async (
  runtime: PreviewRuntime
): Promise<PreviewSnapshot> => {
  const readings = await Promise.all(
    previewRoles.map(async (role) => ({
      role,
      service: await readService(runtime, role),
    }))
  );
  const snapshot = new Map<PreviewRole, PreviewServiceReadback>();
  for (const { role, service } of readings) {
    if (service) {
      snapshot.set(role, service);
    }
  }
  return snapshot;
};

// Reserve room for unrelated sandbox work before Cloud Run reaches its regional
// tag quota and silently drops older no-traffic tags.
const checkTagCapacity = async (runtime: PreviewRuntime) => {
  let tags = 0;
  let next = "";
  do {
    const response = await cloudRunRead(
      runtime,
      `?pageSize=100&pageToken=${encodeURIComponent(next)}`
    );
    if (!response.ok) {
      throw new Error("Could not confirm Cloud Run preview tag capacity");
    }
    const page = parse(
      ServiceList,
      "Invalid regional Cloud Run inventory"
    )(await response.json());
    for (const service of page.services ?? []) {
      tags += service.trafficStatuses?.filter((entry) => entry.tag).length ?? 0;
    }
    if (tags + previewRoles.length > 1980) {
      throw new Error("Cloud Run preview tag capacity is exhausted");
    }
    next = page.nextPageToken ?? "";
  } while (next);
};

// Keep secrets out of command arguments, Alchemy state, and provider diagnostics.
const run = async (
  runtime: PreviewRuntime,
  args: string[],
  message: string,
  input?: string,
  target?: PreviewTarget
) => {
  const { PREVIEW_DATABASE_URL, GH_TOKEN, ...environment } = runtime.env;
  const { exitCode, stdout } = await runtime.spawn({
    args,
    env: {
      ...environment,
      WORKSPACE_PREVIEW_TARGET: target && JSON.stringify(target),
    },
    input,
  });
  if (exitCode !== 0) {
    throw new Error(message);
  }
  return stdout.trim();
};

const gcloud = (
  runtime: PreviewRuntime,
  args: string[],
  message: string,
  input?: string
) =>
  run(
    runtime,
    ["gcloud", ...args, `--project=${previewProject}`, "--quiet"],
    message,
    input
  );

const applyStack = (
  runtime: PreviewRuntime,
  command: "deploy" | "destroy",
  target?: PreviewTarget
) =>
  run(
    runtime,
    [
      alchemy,
      command,
      "backend-preview.alchemy.ts",
      "--stage",
      previewStage,
      "--yes",
      "--no-input",
    ],
    `Alchemy preview ${command} failed`,
    undefined,
    target
  );

const addDatabaseVersion = (runtime: PreviewRuntime, url: string) =>
  gcloud(
    runtime,
    [
      "secrets",
      "versions",
      "add",
      previewDatabaseSecret,
      "--data-file=-",
      "--format=value(name.basename())",
    ],
    "Could not add the preview database secret version",
    url
  );

const purgeDatabaseVersions = async (runtime: PreviewRuntime) => {
  const values = await gcloud(
    runtime,
    ["secrets", "versions", "list", previewDatabaseSecret, "--format=json"],
    "Could not list preview database secret versions"
  );
  const versions = parse(
    SecretVersions,
    "Invalid preview secret version inventory"
  )(JSON.parse(values));
  for (const version of versions) {
    if (version.state !== "DESTROYED") {
      const number = version.name.split("/").at(-1) ?? "";
      await gcloud(
        runtime,
        [
          "secrets",
          "versions",
          "destroy",
          number,
          `--secret=${previewDatabaseSecret}`,
        ],
        "Could not destroy a preview database secret version"
      );
    }
  }
};

const purgeImages = async (runtime: PreviewRuntime) => {
  const values = await gcloud(
    runtime,
    [
      "artifacts",
      "docker",
      "images",
      "list",
      previewImageRepository,
      "--format=json",
    ],
    "Could not list preview images"
  );
  const images = parse(
    RegistryImages,
    "Invalid preview image inventory"
  )(JSON.parse(values));
  for (const image of images) {
    await gcloud(
      runtime,
      [
        "artifacts",
        "docker",
        "images",
        "delete",
        `${previewImageRepository}@${image.version}`,
        "--delete-tags",
      ],
      "Could not delete a preview image"
    );
  }
};

/**
 * Read the services an open pilot deploys to. Every role must exist, each
 * service must be settled and either a seed or owned by this pilot and Neon
 * branch, and the tasks worker must serve its approved origin.
 */
const readDeployableServices = async (
  pilot: Pilot,
  runtime: PreviewRuntime
) => {
  const services = await readSnapshot(runtime);
  requireOwnedServices(services, pilot.pr, pilot.neonBranch);
  const workerBaseOrigin = resolvePreviewServiceOrigin(
    "tasks-worker",
    services.get("tasks-worker")
  );
  if (services.size !== previewRoles.length || !workerBaseOrigin) {
    throw new Error("Preview services must be provisioned before deploy");
  }
  return { services, workerBaseOrigin };
};

/**
 * Check, with reads only, that the open pilot head could deploy to the
 * provisioned services. The workflow runs it before publishing the image.
 * It needs no database URL, image or secret value, and deploy repeats every
 * check against fresh reads.
 */
export const checkPreviewReadiness = async (
  pilot: Pilot,
  runtime: PreviewRuntime = processRuntime
) => {
  await checkPilotHead(pilot, "open", runtime.request, runtime.env.GH_TOKEN);
  await readDeployableServices(pilot, runtime);
  return "Preview services are provisioned for the approved pilot";
};

/** Apply the approved pilot head as a new or retried preview generation, and summarize it. */
export const deployPreview = async (
  pilot: Pilot,
  runtime: PreviewRuntime = processRuntime
) => {
  const checkHead = () =>
    checkPilotHead(pilot, "open", runtime.request, runtime.env.GH_TOKEN);
  await checkHead();
  const { services, workerBaseOrigin } = await readDeployableServices(
    pilot,
    runtime
  );
  const databaseUrl = runtime.env.PREVIEW_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("The approved preview database is required for deploy");
  }
  const candidate = previewCandidateFrom(runtime.env, {
    pilot,
    workerBaseOrigin,
    databaseEndpoint: previewDatabaseEndpoint(databaseUrl),
  });
  await checkPrivateServices(runtime, candidate, services);
  await checkManualQueues(runtime, candidate, "before");
  await checkTagCapacity(runtime);
  const appliedVersion = versionFromAppliedCandidate(services, candidate);
  const cacheQueueOwner = await readCacheQueueOwner(runtime);
  requirePreviewCacheQueueOwner(cacheQueueOwner, candidate);
  requirePreviewCacheGrantRetention(
    await readCacheInvokerGrantRows(runtime),
    services,
    candidate
  );
  await checkQueuesDrained(
    runtime,
    previewQueuesToDrain(services, {
      candidate,
      appliedVersion,
      stackQueues: previewStackQueues(cacheQueueOwner),
    })
  );
  await checkHead();
  const databaseVersion =
    appliedVersion ?? (await addDatabaseVersion(runtime, databaseUrl));
  const target = parse(
    PreviewTarget,
    "Invalid preview database secret version"
  )({
    ...candidate,
    databaseVersion,
    legacySeedRoles: legacySeedRolesFrom(services),
  });
  await checkHead();
  await applyStack(runtime, "deploy", target);
  await checkPrivateServices(runtime, target);
  await checkManualQueues(runtime, target, "after");
  if (target.cacheInvalidation) {
    if ((await readCacheQueueOwner(runtime)) !== "stack") {
      throw new Error(
        "The preview stack did not record its cache invalidation queue"
      );
    }
  } else {
    await checkCacheQueueRemoved(runtime, cacheQueueOwner);
  }
  const deployed = await readSnapshot(runtime);
  for (const role of previewRoles) {
    verifyPreviewRouting(role, deployed.get(role), target);
  }
  await checkHead();
  return `Preview commit ${pilot.sha} serves through ${previewRevision("api", target)} with worker tag ${previewWorkerTag(target)}`;
};

/**
 * Create or resume the seed services from a local operator shell. The seed
 * applies the stack without a target, which stops declaring every cache
 * invalidation resource, so it refuses while the stack state records any of
 * them: removing that queue or its grants is a deploy or cleanup decision.
 * An unreadable state row fails closed.
 */
export const seedPreview = async (runtime: PreviewRuntime = processRuntime) => {
  if (runtime.env.GITHUB_ACTIONS === "true") {
    throw new Error("Preview seed runs only from a local operator shell");
  }
  if (!canResumePreviewSeed(await readSnapshot(runtime))) {
    throw new Error(
      "Preview services contain an active generation or are changing"
    );
  }
  if ((await readStackRows(runtime, previewCacheStackResourceIds)).size > 0) {
    throw new Error(
      "The backend preview stack state records cache invalidation resources a seed would remove"
    );
  }
  await applyStack(runtime, "deploy");
  await checkPrivateServices(runtime);
  return "Preview seed services were created";
};

/** Remove a closed pilot's generation, database secret versions and images. */
export const cleanupPreview = async (
  pilot: Pilot,
  runtime: PreviewRuntime = processRuntime
) => {
  const checkHead = () =>
    checkPilotHead(pilot, "closed", runtime.request, runtime.env.GH_TOKEN);
  await checkHead();
  const services = await readSnapshot(runtime);
  requireOwnedServices(services, pilot.pr, pilot.neonBranch);
  if (
    previewSnapshotFence(services) !==
    previewSnapshotFence(await readSnapshot(runtime))
  ) {
    throw new Error("The preview changed before cleanup");
  }
  await checkHead();
  const cacheQueueOwner = await readCacheQueueOwner(runtime);
  requirePreviewCacheGrantRetention(
    await readCacheInvokerGrantRows(runtime),
    services
  );
  await checkQueuesDrained(
    runtime,
    previewQueuesToDrain(services, {
      stackQueues: previewStackQueues(cacheQueueOwner),
    })
  );
  await checkHead();
  await applyStack(runtime, "destroy");
  if ((await readSnapshot(runtime)).size > 0) {
    throw new Error("Preview cleanup left Cloud Run services behind");
  }
  await checkCacheQueueRemoved(runtime, cacheQueueOwner);
  await checkHead();
  await purgeDatabaseVersions(runtime);
  await purgeImages(runtime);
  return "Preview services, database secret versions and pilot images were removed";
};

const main = async () => {
  const mode = process.argv[2];
  if (mode === "check-opt-ins") {
    checkPreviewOptIns(process.env);
    return;
  }
  if (mode === "seed") {
    process.stdout.write(`${await seedPreview()}\n`);
    return;
  }
  const pilot = parse(
    Pilot,
    "Missing approved pilot identity"
  )({
    pr: process.env.PR_NUMBER,
    ref: process.env.GIT_REF,
    sha: process.env.GIT_SHA,
    neonBranch: process.env.NEON_BRANCH_ID,
  });
  if (mode === "check-readiness") {
    process.stdout.write(`${await checkPreviewReadiness(pilot)}\n`);
  } else if (mode === "deploy") {
    process.stdout.write(`${await deployPreview(pilot)}\n`);
  } else if (mode === "cleanup") {
    process.stdout.write(`${await cleanupPreview(pilot)}\n`);
  } else {
    throw new Error("Unknown backend preview command");
  }
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    // Only fixed diagnostic messages reach CI logs. Provider response bodies,
    // candidate origins, connection strings, and auth values stay on the runner.
    process.stderr.write(
      `${
        error instanceof Error && error.constructor === Error
          ? error.message
          : "Backend preview operation failed"
      }\n`
    );
    process.exitCode = 1;
  }
}
