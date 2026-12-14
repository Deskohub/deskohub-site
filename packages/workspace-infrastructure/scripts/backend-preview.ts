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
  PreviewAutomationQueueReadback,
  PreviewInvokerPolicy,
  PreviewServiceReadback,
  type PreviewSnapshot,
  previewAutomationQueueName,
  previewSnapshotFence,
  requireOwnedServices,
  requirePreviewAutomationInvoker,
  requirePreviewAutomationQueue,
  requirePreviewInvokerPolicy,
  requiresAutomationDrain,
  requireTaskInvokerOwnership,
  resolvePreviewServiceOrigin,
  verifyPreviewRouting,
  versionFromAppliedCandidate,
} from "../src/preview/preview-deployment";
import {
  PreviewCandidate,
  PreviewDotyposVariable,
  PreviewGoogleCalendarSettings,
  PreviewGoogleCalendarVariable,
  type PreviewRole,
  PreviewTarget,
  PreviewWorkerProviderInputs,
  previewAutomationQueues,
  previewDatabaseSecret,
  previewImageRepository,
  previewProject,
  previewRegion,
  previewRevision,
  previewRoles,
  previewServices,
  previewStage,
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
  request: PreviewRequest = fetch,
  token = process.env.GH_TOKEN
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

/** Validate every protected opt-in before the branch lease and publication. */
export const checkPreviewOptIns = (env: NodeJS.ProcessEnv) => {
  previewApiCalendarSettings(env);
  previewWorkerProviderSettings(env);
  previewAutomationQueueSettings(env);
};

const googleRead = async (url: string, method?: "POST") => {
  const token = process.env.GOOGLE_ACCESS_TOKEN;
  if (!token || process.env.GOOGLE_PROJECT_ID !== previewProject) {
    throw new Error(
      "Preview Google Cloud credentials are missing or target another project"
    );
  }
  return authenticatedRequest(url, token, fetch, method);
};

const cloudRunRead = (path: string) => googleRead(`${servicesUrl}${path}`);

const PendingTasks = Schema.Struct({
  tasks: Schema.optional(Schema.Array(Schema.Unknown)),
  nextPageToken: Schema.optional(Schema.String),
});

const readGoogle = async <S extends Schema.Decoder<unknown, never>>(
  schema: S,
  url: string,
  message: string,
  method?: "POST"
) => {
  const response = await googleRead(url, method);
  if (!response.ok) {
    throw new Error(message);
  }
  return parse(schema, message)(await response.json());
};

/** Read the operator's queue and grants without changing them. */
const checkAutomationQueue = async (target: typeof PreviewCandidate.Type) => {
  if (!target.automationQueue || !target.workerInvokers) return;
  const queueUrl = `https://cloudtasks.googleapis.com/v2/${previewAutomationQueueName}`;
  const [queue, policy, invokerPolicy] = await Promise.all([
    readGoogle(
      PreviewAutomationQueueReadback,
      queueUrl,
      "Could not read the approved manual preview automation queue"
    ),
    readGoogle(
      PreviewInvokerPolicy,
      `${queueUrl}:getIamPolicy`,
      "Could not read the manual preview automation queue policy",
      "POST"
    ),
    readGoogle(
      PreviewInvokerPolicy,
      `https://iam.googleapis.com/v1/projects/${previewProject}/serviceAccounts/${target.workerInvokers.tasks}:getIamPolicy`,
      "Could not read the preview tasks invoker policy",
      "POST"
    ),
  ]);
  requirePreviewAutomationQueue(queue, policy);
  requirePreviewAutomationInvoker(invokerPolicy);
};

// Tasks of a replaced generation would target its removed worker tag.
const checkAutomationQueueDrained = async () => {
  const pending = await readGoogle(
    PendingTasks,
    `https://cloudtasks.googleapis.com/v2/${previewAutomationQueueName}/tasks?pageSize=1`,
    "Could not check the manual preview automation queue has drained"
  );
  requireDrainedAutomationPage(pending);
};

export const requireDrainedAutomationPage = (
  pending: typeof PendingTasks.Type
) => {
  if (pending.tasks?.length || pending.nextPageToken) {
    throw new Error("The manual preview automation queue has not drained");
  }
};

const checkPrivateServices = async (
  target?: typeof PreviewCandidate.Type,
  previous?: PreviewSnapshot
) => {
  await Promise.all(
    previewRoles.map(async (role) => {
      const response = await cloudRunRead(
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

const readService = async (role: PreviewRole) => {
  const response = await cloudRunRead(`/${previewServices[role]}`);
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

const readSnapshot = async (): Promise<PreviewSnapshot> => {
  const readings = await Promise.all(
    previewRoles.map(async (role) => ({
      role,
      service: await readService(role),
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
const checkTagCapacity = async () => {
  let tags = 0;
  let next = "";
  do {
    const response = await cloudRunRead(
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
  args: string[],
  message: string,
  input?: string,
  target?: PreviewTarget
) => {
  const { PREVIEW_DATABASE_URL, GH_TOKEN, ...environment } = process.env;
  const child = Bun.spawn(args, {
    cwd: packageRoot,
    env: {
      ...environment,
      WORKSPACE_PREVIEW_TARGET: target && JSON.stringify(target),
    },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [exitCode, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(message);
  }
  return output.trim();
};

const gcloud = (args: string[], message: string, input?: string) =>
  run(
    ["gcloud", ...args, `--project=${previewProject}`, "--quiet"],
    message,
    input
  );

const applyStack = (command: "deploy" | "destroy", target?: PreviewTarget) =>
  run(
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

const addDatabaseVersion = (url: string) =>
  gcloud(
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

const purgeDatabaseVersions = async () => {
  const values = await gcloud(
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

const purgeImages = async () => {
  const values = await gcloud(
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

const deploy = async (pilot: Pilot) => {
  await checkPilotHead(pilot, "open");
  const services = await readSnapshot();
  requireOwnedServices(services, pilot.pr, pilot.neonBranch);
  const workerBaseOrigin = resolvePreviewServiceOrigin(
    "tasks-worker",
    services.get("tasks-worker")
  );
  const databaseUrl = process.env.PREVIEW_DATABASE_URL;
  if (
    services.size !== previewRoles.length ||
    !workerBaseOrigin ||
    !databaseUrl
  ) {
    throw new Error(
      "Preview services or approved database must be provisioned before deploy"
    );
  }
  const tasks = process.env.PREVIEW_TASKS_INVOKER_EMAIL;
  const scheduler = process.env.PREVIEW_SCHEDULER_INVOKER_EMAIL;
  const bypassVersion = process.env.PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION;
  const invokerEmail = process.env.PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL;
  const capabilitySigningVersion =
    process.env.PREVIEW_CAPABILITY_SIGNING_VERSION;
  const cloudinaryVersions = {
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME:
      process.env.PREVIEW_CLOUDINARY_CLOUD_NAME_VERSION || undefined,
    CLOUDINARY_API_KEY:
      process.env.PREVIEW_CLOUDINARY_API_KEY_VERSION || undefined,
    CLOUDINARY_API_SECRET:
      process.env.PREVIEW_CLOUDINARY_API_SECRET_VERSION || undefined,
  };
  const dotyposVersions = providerVersions(
    process.env,
    PreviewDotyposVariable.literals
  );
  const workerProviders = previewWorkerProviderSettings(process.env);
  const apiCalendar = previewApiCalendarSettings(process.env);
  const automationQueue = previewAutomationQueueSettings(process.env);
  const optionalSettings: {
    workerInvokers?: {
      tasks: string | undefined;
      scheduler: string | undefined;
    };
    cacheInvalidation?: {
      bypassVersion: string | undefined;
      invokerEmail: string | undefined;
    };
    capabilitySigningVersion?: string;
    resendWebhookSecretVersion?: string;
    posthogEmailWebhookSigningSecretVersion?: string;
    emailApiKeyVersion?: string;
    sealedStateKeysVersion?: string;
    cloudinaryVersions?: typeof cloudinaryVersions;
    dotyposVersions?: typeof dotyposVersions;
    workerProviders?: typeof workerProviders;
    apiCalendar?: typeof apiCalendar;
    automationQueue?: typeof automationQueue;
    accountingSnapshotKey?: {
      keyId: string | undefined;
      version: string | undefined;
    };
  } = {};
  if (tasks || scheduler)
    optionalSettings.workerInvokers = { tasks, scheduler };
  if (bypassVersion || invokerEmail) {
    optionalSettings.cacheInvalidation = {
      bypassVersion,
      invokerEmail,
    };
  }
  if (capabilitySigningVersion) {
    optionalSettings.capabilitySigningVersion = capabilitySigningVersion;
  }
  if (process.env.PREVIEW_EMAIL_API_KEY_VERSION) {
    optionalSettings.emailApiKeyVersion =
      process.env.PREVIEW_EMAIL_API_KEY_VERSION;
  }
  if (process.env.PREVIEW_RESEND_WEBHOOK_SECRET_VERSION) {
    optionalSettings.resendWebhookSecretVersion =
      process.env.PREVIEW_RESEND_WEBHOOK_SECRET_VERSION;
  }
  if (process.env.PREVIEW_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION) {
    optionalSettings.posthogEmailWebhookSigningSecretVersion =
      process.env.PREVIEW_POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET_VERSION;
  }
  if (process.env.PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION) {
    optionalSettings.sealedStateKeysVersion =
      process.env.PREVIEW_CHECKOUT_PAY_STATE_KEYS_VERSION;
  }
  if (Object.values(cloudinaryVersions).some(Boolean)) {
    optionalSettings.cloudinaryVersions = cloudinaryVersions;
  }
  if (Object.values(dotyposVersions).some(Boolean)) {
    optionalSettings.dotyposVersions = dotyposVersions;
  }
  if (workerProviders) {
    optionalSettings.workerProviders = workerProviders;
  }
  if (apiCalendar) {
    optionalSettings.apiCalendar = apiCalendar;
  }
  if (automationQueue) {
    optionalSettings.automationQueue = automationQueue;
  }
  const accountingSnapshotKey = {
    keyId: process.env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_ID,
    version: process.env.PREVIEW_ACCOUNTING_SNAPSHOT_KEY_VERSION,
  };
  if (accountingSnapshotKey.keyId || accountingSnapshotKey.version) {
    optionalSettings.accountingSnapshotKey = accountingSnapshotKey;
  }
  const candidate = parse(
    PreviewCandidate,
    "The preview candidate is missing an approved image, deployment or database binding"
  )({
    pr: pilot.pr,
    binding: {
      commitSha: pilot.sha,
      deploymentId: process.env.VERCEL_DEPLOYMENT_ID,
      branchTag: previewBackendBranchTag(pilot.ref),
      databaseEndpoint: previewDatabaseEndpoint(databaseUrl),
    },
    neonBranch: pilot.neonBranch,
    image: process.env.IMAGE_REF,
    signingVersion: process.env.PREVIEW_SIGNING_SECRET_VERSION,
    publicOrigin: process.env.PREVIEW_PUBLIC_ORIGIN,
    workerBaseOrigin,
    ...optionalSettings,
  });
  await checkPrivateServices(candidate, services);
  await checkAutomationQueue(candidate);
  await checkTagCapacity();
  const appliedVersion = versionFromAppliedCandidate(services, candidate);
  if (requiresAutomationDrain(services, candidate, appliedVersion)) {
    await checkAutomationQueueDrained();
  }
  await checkPilotHead(pilot, "open");
  const databaseVersion =
    appliedVersion ?? (await addDatabaseVersion(databaseUrl));
  const target = parse(
    PreviewTarget,
    "Invalid preview database secret version"
  )({
    ...candidate,
    databaseVersion,
    legacySeedRoles: legacySeedRolesFrom(services),
  });
  await checkPilotHead(pilot, "open");
  await applyStack("deploy", target);
  await checkPrivateServices(target);
  await checkAutomationQueue(target);
  const deployed = await readSnapshot();
  for (const role of previewRoles) {
    verifyPreviewRouting(role, deployed.get(role), target);
  }
  await checkPilotHead(pilot, "open");
  process.stdout.write(
    `Preview commit ${pilot.sha} serves through ${previewRevision("api", target)} with worker tag ${previewWorkerTag(target)}\n`
  );
};

const cleanup = async (pilot: Pilot) => {
  await checkPilotHead(pilot, "closed");
  const services = await readSnapshot();
  requireOwnedServices(services, pilot.pr, pilot.neonBranch);
  if (
    previewSnapshotFence(services) !==
    previewSnapshotFence(await readSnapshot())
  ) {
    throw new Error("The preview changed before cleanup");
  }
  await checkPilotHead(pilot, "closed");
  if (requiresAutomationDrain(services)) await checkAutomationQueueDrained();
  await applyStack("destroy");
  if ((await readSnapshot()).size > 0) {
    throw new Error("Preview cleanup left Cloud Run services behind");
  }
  await purgeDatabaseVersions();
  await purgeImages();
  process.stdout.write(
    "Preview services, database secret versions and pilot images were removed\n"
  );
};

const main = async () => {
  const mode = process.argv[2];
  if (mode === "check-opt-ins") {
    checkPreviewOptIns(process.env);
    return;
  }
  if (mode === "seed" && process.env.GITHUB_ACTIONS !== "true") {
    if (!canResumePreviewSeed(await readSnapshot())) {
      throw new Error(
        "Preview services contain an active generation or are changing"
      );
    }
    await applyStack("deploy");
    await checkPrivateServices();
    process.stdout.write("Preview seed services were created\n");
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
  if (mode === "deploy") {
    await deploy(pilot);
  } else if (mode === "cleanup") {
    await cleanup(pilot);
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
