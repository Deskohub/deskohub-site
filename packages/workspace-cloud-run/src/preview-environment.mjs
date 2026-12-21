// Per-PR identity of an on-demand Workspace preview environment.
//
// Every name here is derived from the repository and the PR alone, so each PR
// owns a disjoint set of sandbox resources and two PRs never write to the same
// one. The version is derived from the exact head SHA alone, so editing the
// PR's flows or label never asks for another build. Branch bindings follow the
// live head ref: the preview branch lease, the Vercel Git branch and the
// integration-owned Neon branch.
//
// The trusted preview request resolver loads this module with nothing but
// Node built-ins, so keep it free of package imports.
import { previewBackendBranchTag, previewDeploymentIdPattern } from "./preview-identity.mjs";
import { deepFreeze, denseDataArray, ownDataFields } from "./data-fields.mjs";
import { sha256Hex } from "./sha256.mjs";

// Only the approved origin's fingerprint goes in a worker revision. The
// runtime receives the actual destination through the controller's binding.
export const previewCallbackOriginFingerprintVariable = "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256";
export const previewRuntimeBindingVariable = "WORKSPACE_PREVIEW_RUNTIME_BINDING";
export const pilotCallbackOriginVariable = "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN";

/** @param {string} origin Canonical HTTPS deployment origin without a slash. */
export const previewCallbackOriginFingerprint = (origin) => sha256Hex(origin);

export const previewEnvironmentSchema = "workspace-preview-environment/v1";

const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const region = "europe-west1";

export { project as previewSandboxProject, projectNumber as previewSandboxProjectNumber, region as previewSandboxRegion };

/**
 * Every per-PR name starts with this prefix. No pilot, nightly, production or
 * other sandbox resource does: they all start with `workspace-`.
 */
export const previewEnvironmentPrefix = "wp-";

/**
 * Alchemy state of every per-PR stack. Separate from the manual pilot's
 * `deskohub-workspace-sandbox-backend-preview-state`; each PR is its own stage.
 */
export const previewEnvironmentState = {
  bucket: `${project}-preview-environments-state`,
  stack: "DeskohubWorkspacePreviewEnvironment",
};

// Images must exist before the first service rollout and outlive its final
// revision. Give their Alchemy stack the same PR stage in a separate prefix.
export const deskohubRepositoryId = 1015951989;
export const previewRegistryStack = "DeskohubWorkspacePreviewRegistry";
export const previewRegistryLogicalId = "PreviewImageRepository";

/** GCP label keys that tie a resource to one PR's environment. */
export const previewEnvironmentLabels = {
  environment: "deskohub-preview-environment",
  repository: "deskohub-preview-repository",
  pr: "deskohub-preview-pr",
  commit: "deskohub-preview-commit",
};

/** Queue suffixes, one per topic the preview delivers through Cloud Tasks. */
export const previewEnvironmentQueueTopics = {
  "workspace-cache-invalidation": "cache-invalidation",
  "workspace-email-automation-unit": "email-automation-unit",
  "workspace-paid-fulfillment": "paid-fulfillment",
  "workspace-late-payment-recovery": "late-payment-recovery",
  "workspace-reservation-hold-cleanup": "reservation-hold-cleanup",
};

/** @type {ReadonlyArray<keyof typeof previewEnvironmentQueueTopics>} */
export const previewQueueTopics = Object.freeze(Object.keys(previewEnvironmentQueueTopics));

/**
 * A teardown keeps all but a prefix of the declared queues. Always return
 * the canonical names. Do not iterate or invoke accessors on the input.
 * @param {unknown} value
 */
export const remainingPreviewQueues = (value) => {
  if (!Array.isArray(value)) return;
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > previewQueueTopics.length) return;
  if (Reflect.ownKeys(value).length !== length + 1) return;
  const topics = previewQueueTopics.slice(previewQueueTopics.length - length);
  for (const [index, topic] of topics.entries()) {
    const own = Object.getOwnPropertyDescriptor(value, index);
    if (!own || !("value" in own) || own.value !== topic) return;
  }
  return Object.freeze(topics);
};

export const previewCloudTasksAgent = `serviceAccount:service-${projectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`;

const pascal = (suffix) =>
  suffix
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");

/** Update the task destination before its producers and the public API. */
export const previewRolloutOrder = Object.freeze(/** @type {const} */ (["tasks-worker", "scheduler-worker", "api"]));

/** Top-level Alchemy service IDs by preview role. */
export const previewServiceLogicalIds = Object.freeze({
  api: "PreviewEnvironmentApi",
  "tasks-worker": "PreviewEnvironmentTasksWorker",
  "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
});

/** Top-level Alchemy IDs for the database secret and its direct grants. */
export const previewDatabaseSecretLogicalIds = Object.freeze({
  secret: "PreviewEnvironmentDatabaseSecret",
  accessors: Object.freeze({
    api: "PreviewEnvironmentDatabaseSecretAccessorApi",
    worker: "PreviewEnvironmentDatabaseSecretAccessorWorker",
  }),
});

/** Top-level Alchemy IDs for the settings secret and its direct grants. */
export const previewSettingsSecretLogicalIds = Object.freeze({
  secret: "PreviewEnvironmentSettingsSecret",
  accessors: Object.freeze({
    api: "PreviewEnvironmentSettingsSecretAccessorApi",
    worker: "PreviewEnvironmentSettingsSecretAccessorWorker",
  }),
});

/** Top-level Alchemy IDs for every foundation secret and its direct grants. */
export const previewFoundationSecrets = Object.freeze({
  database: previewDatabaseSecretLogicalIds,
  settings: previewSettingsSecretLogicalIds,
});

/** Logical IDs of the environment's service accounts, by role. */
export const previewAccountLogicalIds = Object.freeze({
  api: "PreviewEnvironmentAccountApi",
  worker: "PreviewEnvironmentAccountWorker",
  "frontend-invoker": "PreviewEnvironmentAccountFrontendInvoker",
  "tasks-invoker": "PreviewEnvironmentAccountTasksInvoker",
  "scheduler-invoker": "PreviewEnvironmentAccountSchedulerInvoker",
});

/**
 * The logical ID each topic's queue must have in the per-PR stack
 * (`previewEnvironmentState.stack`, stage = environment ID), e.g.
 * `PreviewEnvironmentQueueCacheInvalidation`. The stack declares each queue
 * at the top level, so its row's FQN is the logical ID itself.
 * @type {Readonly<Record<keyof typeof previewEnvironmentQueueTopics, string>>}
 */
export const previewQueueLogicalIds = Object.freeze(
  Object.fromEntries(
    Object.entries(previewEnvironmentQueueTopics).map(([topic, suffix]) => [
      topic,
      `PreviewEnvironmentQueue${pascal(suffix)}`,
    ])
  )
);

/** Logical IDs of the grants on the environment's tasks invoker. */
export const previewQueueInvokerGrantLogicalIds = Object.freeze({
  tokenCreator: "PreviewEnvironmentTasksInvokerTokenCreator",
  actAs: Object.freeze({
    api: "PreviewEnvironmentTasksInvokerActAsApi",
    worker: "PreviewEnvironmentTasksInvokerActAsWorker",
  }),
});

/** The entire first (draining) declaration, before service or enqueue grants. */
export const previewFoundationLogicalIds = Object.freeze([
  ...Object.values(previewAccountLogicalIds),
  ...Object.values(previewQueueLogicalIds),
  ...Object.values(previewFoundationSecrets).flatMap(({ secret, accessors }) => [
    secret,
    ...Object.values(accessors),
  ]),
  previewQueueInvokerGrantLogicalIds.tokenCreator,
  ...Object.values(previewQueueInvokerGrantLogicalIds.actAs),
]);

/**
 * Top-level Alchemy ID for one runtime's enqueue grant on a preview queue.
 * @param {string} logicalId
 * @param {"api" | "worker"} enqueuer
 */
export const previewQueueEnqueuerLogicalId = (logicalId, enqueuer) =>
  `${logicalId}Enqueuer${pascal(enqueuer)}`;

/**
 * Map the producers declared by workspaceQueueContracts to PR runtimes.
 * Both workers share one account. Hold cleanup deliberately narrows its
 * contract: the contract lists both workers, but only the API schedules a
 * cleanup (the tasks worker consumes and retries by response, the scheduler
 * sweeps), so a PR's worker gets no enqueue grant on that queue. Production,
 * sandbox, pilot and nightly deployments keep the contract's producers.
 * Each listed runtime needs roles/cloudtasks.enqueuer on the topic's queue
 * and roles/iam.serviceAccountUser on this PR's tasks invoker.
 * @type {Readonly<Record<keyof typeof previewEnvironmentQueueTopics, readonly ("api" | "worker")[]>>}
 */
export const previewQueueEnqueuers = Object.freeze({
  "workspace-cache-invalidation": Object.freeze(["api", "worker"]),
  "workspace-email-automation-unit": Object.freeze(["worker"]),
  "workspace-paid-fulfillment": Object.freeze(["api", "worker"]),
  "workspace-late-payment-recovery": Object.freeze(["api", "worker"]),
  "workspace-reservation-hold-cleanup": Object.freeze(["api"]),
});

// Keep these in sync with Workspace queue contracts. The protected Node
// inventory cannot load the infrastructure package or its Effect runtime.
/** @param {string} maxRetryDuration */
const retry = (maxRetryDuration, maxAttempts = -1) => Object.freeze({
  maxAttempts, maxRetryDuration, minBackoff: "60s", maxBackoff: "900s", maxDoublings: 4,
});

export const previewQueueRetryConfigs = Object.freeze({
  "workspace-cache-invalidation": retry("3600s", 5),
  "workspace-email-automation-unit": retry("604800s"),
  "workspace-paid-fulfillment": retry("86400s"),
  "workspace-late-payment-recovery": retry("604800s"),
  "workspace-reservation-hold-cleanup": retry("3600s"),
});

const serviceSuffixes = {
  api: "api",
  "tasks-worker": "tasks",
  "scheduler-worker": "scheduler",
};

/** The runtime identity and the sole direct invoker of each service. */
export const previewServiceAccounts = /** @type {const} */ ({
  api: { runtime: "api", invoker: "frontend-invoker" },
  "tasks-worker": { runtime: "worker", invoker: "tasks-invoker" },
  "scheduler-worker": { runtime: "worker", invoker: "scheduler-invoker" },
});

/**
 * The scheduler shares the worker account but never mounts the application settings.
 * @type {ReadonlyArray<keyof typeof previewServiceAccounts>}
 */
export const previewApplicationSettingsRoles = Object.freeze(["api", "tasks-worker"]);

const accountSuffixes = {
  api: "api",
  worker: "worker",
  "frontend-invoker": "front-inv",
  "tasks-invoker": "tasks-inv",
  "scheduler-invoker": "sched-inv",
};

const repositoryIdPattern = /^[1-9][0-9]{0,19}$/;
const prNumberPattern = /^[1-9][0-9]{0,8}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const environmentIdSource = "wp-[0-9a-f]{6}-[1-9][0-9]{0,8}";
export const environmentIdPattern = new RegExp(`^${environmentIdSource}$`);
const secretPurposePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// A Cloud Run service's tagged host, `<tag>---<service>-<project number>`, is
// one DNS label of at most 63 characters, and tags are 18 characters long.
const maxServiceName = 63 - "---".length - 18 - `-${projectNumber}`.length;
const serviceAccountPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const queuePattern = /^[a-z][a-z0-9-]{0,99}$/;

class PreviewEnvironmentError extends Error {}

const requireMatch = (pattern, value, what) => {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new PreviewEnvironmentError(`Invalid ${what}.`);
  }
  return value;
};

/**
 * Artifact Registry cannot remove a tagged image under immutable tags.
 * Give each PR its own repository so its whole history can be retired
 * together once all references and ownership have been checked.
 * @param {string} environmentId
 */
export const previewImageRegistry = (environmentId) => {
  const id = `${requireMatch(environmentIdPattern, environmentId, "environment ID")}-images`;
  const name = `projects/${project}/locations/${region}/repositories/${id}`;
  const registryUri = `${region}-docker.pkg.dev/${project}/${id}`;
  return {
    id,
    name,
    registryUri,
    image: `${registryUri}/backend`,
    packageName: `${name}/packages/backend`,
  };
};

/**
 * The sandbox Workload Identity Pool that holds only Vercel deployment
 * subjects: its single provider maps `google.subject` to the signed
 * `deployment_id` of a Vercel OIDC token. The shared pilot pool maps
 * `sub`, which every preview shares, and never grants a per-PR identity.
 */
export const previewFrontendPool = `projects/${projectNumber}/locations/global/workloadIdentityPools/workspace-vercel-deployments`;

export const previewFrontendProvider = `${previewFrontendPool}/providers/vercel`;

/** Top-level Alchemy ID of the PR's frontend Workload Identity grant. */
export const previewFrontendGrantLogicalId =
  "PreviewEnvironmentFrontendWorkloadIdentity";

/** Only these new rows extend a settled draining foundation. */
export const previewServiceInvokerLogicalIds = Object.freeze({
  api: `${previewServiceLogicalIds.api}Invoker`,
  "tasks-worker": `${previewServiceLogicalIds["tasks-worker"]}Invoker`,
  "scheduler-worker": `${previewServiceLogicalIds["scheduler-worker"]}Invoker`,
});

export const previewInitialServiceGrantLogicalIds = Object.freeze([
  previewServiceInvokerLogicalIds["tasks-worker"],
  previewServiceInvokerLogicalIds["scheduler-worker"],
  previewServiceInvokerLogicalIds.api,
  previewFrontendGrantLogicalId,
]);

export const previewInitialServiceLogicalIds = Object.freeze([
  ...Object.values(previewServiceLogicalIds),
  ...Object.values(previewServiceInvokerLogicalIds),
  previewFrontendGrantLogicalId,
]);

// The frontend grant depends on all three invocation grants. Retire that
// trust first, then the API permission. Workers can still finish deliveries.
export const previewAdmissionGrants = Object.freeze({
  frontend: Object.freeze({
    logicalId: previewFrontendGrantLogicalId,
    parents: Object.freeze([
      previewAccountLogicalIds["frontend-invoker"], ...Object.values(previewServiceInvokerLogicalIds),
    ]),
  }),
  api: Object.freeze({
    logicalId: previewServiceInvokerLogicalIds.api,
    parents: Object.freeze([previewAccountLogicalIds["frontend-invoker"], previewServiceLogicalIds.api]),
  }),
});

export const previewClosedServiceLogicalIds = Object.freeze(previewInitialServiceLogicalIds.filter(
  (id) => id !== previewFrontendGrantLogicalId && id !== previewServiceInvokerLogicalIds.api,
));

/** @param {keyof typeof previewServiceAccounts} role */
function serviceFoundationParents(role) {
  const { runtime } = previewServiceAccounts[role];
  /** @type {string[]} */
  const parents = [
    previewAccountLogicalIds[runtime],
    previewDatabaseSecretLogicalIds.accessors[runtime],
  ];
  if (previewApplicationSettingsRoles.includes(role)) parents.push(previewSettingsSecretLogicalIds.accessors[runtime]);
  return parents;
}

/**
 * Each earlier row must have a list, including rows that gain no dependents.
 * @param {readonly string[]} ids
 * @param {(add: (parent: string, child: string) => void) => void} connect
 */
function previewDependents(ids, connect) {
  /** @type {Map<string, string[]>} */
  const edges = new Map(ids.map((id) => [id, []]));
  connect((parent, child) => {
    const dependents = edges.get(parent);
    if (!dependents) throw new Error("Missing preview dependency");
    dependents.push(child);
  });
  return Object.freeze(Object.fromEntries(
    [...edges].map(([id, dependents]) => [id, Object.freeze(dependents)]),
  ));
}

/**
 * The only dependencies Alchemy adds to the foundation during the first
 * service deployment. An empty list means the row must stay at the same
 * generation. Use the same edges to check individual writes and the final
 * receipt once Alchemy releases its lease.
 */
export const previewInitialServiceDependents = previewDependents(previewFoundationLogicalIds, (add) => {
  for (const role of previewRolloutOrder) {
    for (const parent of serviceFoundationParents(role)) add(parent, previewServiceLogicalIds[role]);
    add(previewAccountLogicalIds[previewServiceAccounts[role].invoker], previewServiceInvokerLogicalIds[role]);
  }
  add(previewAccountLogicalIds["frontend-invoker"], previewFrontendGrantLogicalId);
});

/**
 * The declaration, settled row readers and retirement plans all identify
 * the same seven delivery grants. The secret name is the one returned by
 * Secret Manager, spelled with the sandbox project number or ID.
 * @param {ReturnType<typeof previewEnvironmentResources>} resources
 * @param {typeof project | typeof projectNumber} parent
 */
export const previewDeliveryGrantProps = (resources, parent) => {
  const accounts = resources.service_accounts;
  const invoker = `projects/${project}/serviceAccounts/${accounts["tasks-invoker"]}`;
  const runtimes = /** @type {const} */ (["api", "worker"]);
  return [
    ...Object.entries(previewFoundationSecrets).flatMap(([purpose, { accessors }]) => {
      const secretId = previewEnvironmentSecretId(resources.environment_id, purpose);
      return runtimes.map((runtime) => ({
        logicalId: accessors[runtime],
        props: /** @type {const} */ ({
          kind: "secretmanager.secret",
          name: `projects/${parent}/secrets/${secretId}`,
          role: "roles/secretmanager.secretAccessor",
          member: `serviceAccount:${accounts[runtime]}`,
        }),
      }));
    }),
    {
      logicalId: previewQueueInvokerGrantLogicalIds.tokenCreator,
      props: /** @type {const} */ ({
        kind: "iam.serviceAccount", name: invoker,
        role: "roles/iam.serviceAccountTokenCreator", member: previewCloudTasksAgent,
      }),
    },
    ...runtimes.map((runtime) => ({
      logicalId: previewQueueInvokerGrantLogicalIds.actAs[runtime],
      props: /** @type {const} */ ({
        kind: "iam.serviceAccount", name: invoker,
        role: "roles/iam.serviceAccountUser",
        member: `serviceAccount:${accounts[runtime]}`,
      }),
    })),
  ];
};

/**
 * @param {ReturnType<typeof previewEnvironmentResources>} resources
 * @param {keyof typeof previewServiceAccounts} role
 * @returns {{kind: "run.service", name: string, role: "roles/run.invoker", member: string}}
 */
export const previewServiceGrantProps = (resources, role) => ({
  kind: "run.service",
  name: `projects/${project}/locations/${resources.region}/services/${resources.services[role]}`,
  role: "roles/run.invoker",
  member: `serviceAccount:${resources.service_accounts[previewServiceAccounts[role].invoker]}`,
});

/**
 * @param {ReturnType<typeof previewEnvironmentResources>} resources
 * @param {string} deploymentId
 * @returns {{kind: "iam.serviceAccount", name: string, role: "roles/iam.workloadIdentityUser", member: string}}
 */
export const previewFrontendGrantProps = (resources, deploymentId) => ({
  kind: "iam.serviceAccount",
  name: `projects/${project}/serviceAccounts/${resources.service_accounts["frontend-invoker"]}`,
  role: "roles/iam.workloadIdentityUser",
  member: previewFrontendPrincipal(deploymentId),
});

/**
 * Exact IAM.Member inputs and recorded attributes for one queue producer.
 * @param {ReturnType<typeof previewEnvironmentResources>} resources
 * @param {keyof typeof previewEnvironmentQueueTopics} topic
 * @param {"api" | "worker"} account
 * @returns {{kind: "cloudtasks.queue", name: string, role: "roles/cloudtasks.enqueuer", member: string}}
 */
export const previewQueueGrantProps = (resources, topic, account) => ({
  kind: "cloudtasks.queue",
  name: `projects/${project}/locations/${resources.region}/queues/${resources.queues[topic]}`,
  role: "roles/cloudtasks.enqueuer",
  member: `serviceAccount:${resources.service_accounts[account]}`,
});

/** The only additions when enabling publishers on a confirmed draining stage. */
export const previewPublishingGrants = Object.freeze(previewQueueTopics.flatMap((topic) =>
  previewQueueEnqueuers[topic].map((account) => Object.freeze({
    topic, account, logicalId: previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], account),
  }))
));
export const previewPublishingLogicalIds = Object.freeze(previewPublishingGrants.map(({ logicalId }) => logicalId));
export const previewPublishingDependents = previewDependents(
  [...previewFoundationLogicalIds, ...previewInitialServiceLogicalIds],
  (add) => {
    for (const { topic, account, logicalId } of previewPublishingGrants) {
      add(previewQueueLogicalIds[topic], logicalId);
      add(previewAccountLogicalIds[account], logicalId);
    }
  }
);

/**
 * @typedef {"grant" | "service" | "secret" | "account"} PreviewDeliveryStepKind
 * @typedef {{ readonly logicalId: string, readonly parents: readonly string[] }} PreviewDeliveryRow
 * @typedef {{
 *   readonly id: string,
 *   readonly kind: PreviewDeliveryStepKind,
 *   readonly target: string,
 *   readonly rows: readonly PreviewDeliveryRow[],
 * }} PreviewDeliveryStep
 */

/**
 * @param {string} id
 * @param {PreviewDeliveryStepKind} kind
 * @param {string} target
 * @param {ReadonlyArray<readonly [string, readonly string[]]>} rows
 * @returns {PreviewDeliveryStep}
 */
const deliveryStep = (id, kind, target, rows) => Object.freeze({
  id, kind, target,
  rows: Object.freeze(rows.map(([logicalId, parents]) => Object.freeze({
    logicalId, parents: Object.freeze([...parents]),
  }))),
});

const deliveryWorkers = /** @type {const} */ (["tasks-worker", "scheduler-worker"]);
const tasksInvokerAccount = previewAccountLogicalIds["tasks-invoker"];

/**
 * Retires a closed, drained preview's remaining delivery one step at a time.
 * The first step starts from the stack after its last queue is deleted. Each
 * step removes only rows no later step's rows depend on; `parents` lists
 * every direct upstream of a row in that stack, so those are exactly the
 * edges its removal drops.
 * @type {readonly PreviewDeliveryStep[]}
 */
export const previewDeliverySteps = Object.freeze([
  ...deliveryWorkers.map((role) => deliveryStep(`${role}-invoker`, "grant", role, [[
    previewServiceInvokerLogicalIds[role],
    [previewServiceLogicalIds[role], previewAccountLogicalIds[previewServiceAccounts[role].invoker]],
  ]])),
  ...[...deliveryWorkers, /** @type {const} */ ("api")].map((role) =>
    deliveryStep(`${role}-service`, "service", role, [[
      previewServiceLogicalIds[role], serviceFoundationParents(role),
    ]])
  ),
  ...Object.entries(previewFoundationSecrets).flatMap(([purpose, { secret, accessors }]) => [
    deliveryStep(`${purpose}-access`, "grant", purpose, Object.entries(accessors).map(
      ([runtime, id]) => [id, [secret, previewAccountLogicalIds[/** @type {"api" | "worker"} */ (runtime)]]],
    )),
    deliveryStep(`${purpose}-secret`, "secret", purpose, [[secret, []]]),
  ]),
  deliveryStep("tasks-invocation", "grant", "tasks-invoker", [
    [previewQueueInvokerGrantLogicalIds.tokenCreator, [tasksInvokerAccount]],
    ...Object.entries(previewQueueInvokerGrantLogicalIds.actAs).map(([runtime, id]) => /** @type {const} */ ([
      id, [tasksInvokerAccount, previewAccountLogicalIds[/** @type {"api" | "worker"} */ (runtime)]],
    ])),
  ]),
  ...(/** @type {const} */ (["api", "worker", "tasks-invoker", "scheduler-invoker", "frontend-invoker"])).map(
    (role) => deliveryStep(`${role}-account`, "account", role, [[previewAccountLogicalIds[role], []]]),
  ),
]);

/** @type {ReadonlyMap<string, PreviewDeliveryStep>} */
const deliveryStepsById = new Map(previewDeliverySteps.map((step) => [step.id, step]));

/**
 * The canonical step with exactly this ID, or undefined. Never coerces.
 * @param {unknown} id
 */
export const previewDeliveryStep = (id) =>
  typeof id === "string" ? deliveryStepsById.get(id) : undefined;

/**
 * The principal of exactly one Vercel deployment in the frontend pool.
 * Fails for anything but a canonical deployment ID string.
 * @param {unknown} deploymentId
 */
export const previewFrontendPrincipal = (deploymentId) =>
  `principal://iam.googleapis.com/${previewFrontendPool}/subject/${requireMatch(previewDeploymentIdPattern, deploymentId, "deployment ID")}`;

// Any name an environment owns: its ID, then `-<suffix>` starting with a letter.
const environmentResourceSource = `${environmentIdSource}-[a-z][a-z0-9-]*`;
const environmentServicePattern = new RegExp(`^${environmentResourceSource}$`);
const environmentServiceHostPattern = new RegExp(
  `^${environmentResourceSource}-${projectNumber}\\.[a-z0-9-]+\\.run\\.app$`
);
const environmentAccountPattern = new RegExp(
  `^${environmentResourceSource}@${project}\\.iam\\.gserviceaccount\\.com$`
);

/**
 * Whether a value names a per-PR environment's resource: a Cloud Run service
 * name in the reserved namespace, a URL of such a sandbox service or any of
 * its tags, or such a sandbox service account. Pilot, nightly, production
 * names and unrelated URLs that merely start with `wp-` never match. Use it to
 * refuse work, never to approve a destination.
 * @param {unknown} value
 */
export const namesPreviewEnvironmentResource = (value) => {
  if (typeof value !== "string") return false;
  const name = value.toLowerCase();
  if (environmentServicePattern.test(name) || environmentAccountPattern.test(name)) {
    return true;
  }
  // An absolute DNS name can also carry its root label.
  const hostname = URL.parse(value)?.hostname.replace(/\.$/, "") ?? "";
  return environmentServiceHostPattern.test(hostname.split("---").at(-1) ?? "");
};

/**
 * The environment ID of one PR in one repository: `wp-<repository>-<pr>`,
 * where `<repository>` hashes the GitHub repository ID. Distinct PRs of a
 * repository always get distinct IDs. Each name below appends `-<suffix>`
 * starting with a letter to it, so one PR's names are never another's.
 * @param {{ repositoryId: string | number, prNumber: string | number }} scope
 */
export const previewEnvironmentId = ({ repositoryId, prNumber }) => {
  const repository = requireMatch(
    repositoryIdPattern,
    String(repositoryId),
    "repository ID"
  );
  const pr = requireMatch(prNumberPattern, String(prNumber), "PR number");
  const scope = sha256Hex(`github-repository:${repository}`).slice(0, 6);
  return `${previewEnvironmentPrefix}${scope}-${pr}`;
};

/** @param {string} id @param {string} purpose */
const formatSecretId = (id, purpose) => `${id}-${purpose}`;

/** Check the database pin's shape before discovering its exact owner. */
export const previewDatabaseSecretIdPattern = new RegExp(
  `^${formatSecretId(environmentIdSource, "database")}$`
);

/**
 * The dedicated Secret Manager secret that holds one value of a PR's
 * environment, such as `database`, `settings` or `dotypos-client-id`.
 * @param {string} environmentId
 * @param {string} purpose
 */
export const previewEnvironmentSecretId = (environmentId, purpose) =>
  formatSecretId(
    requireMatch(environmentIdPattern, environmentId, "environment ID"),
    requireMatch(secretPurposePattern, purpose, "secret purpose")
  );

// A logical ID keeps this many hex characters of the deployment's hash, so
// the longest one, `PreviewRecordFrontend<key>`, stays under 63 characters.
const deploymentKeyLength = 40;

/**
 * The runtime secret a trusted controller stores for one Vercel deployment
 * of one PR: its secret ID, numbered name and version 1, the deployment's
 * frontend principal, and the logical IDs of the secret and its three
 * accessor grants in the PR's own stack. Throws a TypeError for anything but
 * a canonical environment ID string and a canonical deployment ID string.
 * @param {unknown} environmentId
 * @param {unknown} deploymentId
 */
export const previewDeploymentSecret = (environmentId, deploymentId) => {
  if (
    typeof environmentId !== "string" ||
    !environmentIdPattern.test(environmentId) ||
    typeof deploymentId !== "string" ||
    !previewDeploymentIdPattern.test(deploymentId)
  ) {
    throw new TypeError("Invalid preview deployment secret scope.");
  }
  const hash = sha256Hex(deploymentId);
  const secretId = previewEnvironmentSecretId(environmentId, `runtime-${hash}`);
  const name = `projects/${projectNumber}/secrets/${secretId}`;
  const key = hash.slice(0, deploymentKeyLength);
  return Object.freeze({
    secretId,
    name,
    version: `${name}/versions/1`,
    principal: previewFrontendPrincipal(deploymentId),
    logicalIds: Object.freeze({
      secret: `PreviewRecord${key}`,
      api: `PreviewRecordApi${key}`,
      worker: `PreviewRecordWorker${key}`,
      frontend: `PreviewRecordFrontend${key}`,
    }),
  });
};

/**
 * Alchemy stack of a PR's deployment runtime secrets, in the per-PR state
 * bucket at the PR's own stage. Separate from the environment stack, so
 * adding or retiring a deployment's secret never touches an environment row.
 */
export const previewRecordStack = "DeskohubWorkspacePreviewRecord";

/**
 * @typedef {"empty" | "services" | "frontend"} PreviewRecordPhase
 * @typedef {"api" | "worker" | "frontend"} PreviewRecordReader
 */

/**
 * Readers of one deployment's secret, in declaration order, by phase.
 * @type {Readonly<Record<PreviewRecordPhase, readonly PreviewRecordReader[]>>}
 */
const recordReaders = Object.freeze({
  empty: Object.freeze([]),
  services: Object.freeze(/** @type {const} */ (["api", "worker"])),
  frontend: Object.freeze(/** @type {const} */ (["api", "worker", "frontend"])),
});

// At most one outgoing and one incoming deployment hold a secret at a time.
const maxRecords = 2;

/**
 * Phases an incoming record may have beside an outgoing one, by the
 * outgoing record's phase. An outgoing record has always lost its frontend
 * grant. Once it also lost its runtime readers, it stays only beside a
 * replacement the runtimes can read.
 * @type {Readonly<Partial<Record<PreviewRecordPhase, readonly PreviewRecordPhase[]>>>}
 */
const incomingPhases = Object.freeze({
  services: Object.freeze(/** @type {const} */ (["empty", "services", "frontend"])),
  empty: Object.freeze(/** @type {const} */ (["services", "frontend"])),
});

/** @returns {never} */
const refuseRecordPlan = () => {
  throw new TypeError("Invalid preview record plan.");
};

/** @param {unknown} value */
const recordInput = (value) => {
  if (!value || typeof value !== "object") return refuseRecordPlan();
  const fields = ownDataFields(value);
  if (!fields || Object.keys(fields).length !== 2 ||
      !Object.hasOwn(fields, "deploymentId") || !Object.hasOwn(fields, "phase")) return refuseRecordPlan();
  const { deploymentId, phase } = fields;
  if (typeof deploymentId !== "string" || typeof phase !== "string" || !Object.hasOwn(recordReaders, phase)) {
    return refuseRecordPlan();
  }
  return { deploymentId, phase: /** @type {PreviewRecordPhase} */ (phase) };
};

/**
 * The record stack's whole declaration for a Deskohub PR: each deployment's
 * secret and the readers its phase grants, oldest first. At most two
 * deployments hold a secret at once. With two, the outgoing one has already
 * withdrawn its frontend grant, so it is at `services`, or at `empty` once
 * its runtime readers are gone too, which leaves it only beside an incoming
 * record at `services` or `frontend`. `[]` retires
 * every record. `dependents` lists, per declared logical ID, the direct
 * downstream rows Alchemy records for it, in declaration order; no record
 * depends on another. Throws a TypeError for anything but a primitive PR
 * number and a plain array of plain `{ deploymentId, phase }` objects with
 * distinct deployment IDs, before deriving any name.
 * @param {unknown} prNumber
 * @param {unknown} deployments
 */
export const previewRecordPlan = (prNumber, deployments) => {
  if (typeof prNumber !== "number" && typeof prNumber !== "string") refuseRecordPlan();
  const array = denseDataArray(deployments, maxRecords);
  if (!array) return refuseRecordPlan();
  const inputs = array.map(recordInput);
  const deploymentIds = inputs.map(({ deploymentId }) => deploymentId);
  if (new Set(deploymentIds).size !== inputs.length) refuseRecordPlan();
  if (inputs.length === maxRecords) {
    const [outgoing, incoming] = inputs;
    const allowed = outgoing && Object.hasOwn(incomingPhases, outgoing.phase) ? incomingPhases[outgoing.phase] : undefined;
    if (!incoming || !allowed?.includes(incoming.phase)) refuseRecordPlan();
  }
  let resources;
  try {
    resources = previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber,
    });
  } catch {
    return refuseRecordPlan();
  }
  const records = inputs.map(({ deploymentId, phase }) => {
    const identity = previewDeploymentSecret(resources.environment_id, deploymentId);
    const ids = identity.logicalIds;
    const readers = recordReaders[phase];
    const frontendDependents = phase === "frontend" ? [ids.frontend] : [];
    /** @type {Readonly<Record<string, readonly string[]>>} */
    const dependents = Object.fromEntries([
      [ids.secret, readers.map((reader) => ids[reader])],
      ...readers.map((reader) => [ids[reader], reader === "frontend" ? [] : [...frontendDependents]]),
    ]);
    return { deploymentId, phase, identity, readers, dependents };
  });
  const logicalIds = records.flatMap(({ dependents }) => Object.keys(dependents));
  const secretIds = records.map(({ identity }) => identity.secretId);
  // Logical IDs keep only a prefix of each deployment's hash.
  if (new Set(logicalIds).size !== logicalIds.length || new Set(secretIds).size !== secretIds.length) {
    refuseRecordPlan();
  }
  return deepFreeze({ resources, records, logicalIds });
};

/**
 * The phase each removal moves the oldest record from, and to; `undefined`
 * drops the record altogether.
 * @type {Readonly<Record<"frontend" | "services" | "container", readonly [PreviewRecordPhase, PreviewRecordPhase | undefined]>>}
 */
const recordRemovals = Object.freeze({
  frontend: Object.freeze(/** @type {const} */ (["frontend", "services"])),
  services: Object.freeze(/** @type {const} */ (["services", "empty"])),
  container: Object.freeze(/** @type {const} */ (["empty", undefined])),
});

/** @returns {never} */
const refuseRecordRemoval = () => {
  throw new TypeError("Invalid preview record removal.");
};

/**
 * One retirement step of the oldest record in a PR's record stack: the plan
 * before it, the plan after it and the logical IDs it retires, in `before`
 * order. `deployments` is the whole record stack before the step, oldest
 * first, as `previewRecordPlan` takes it. `remove` names the step:
 * `frontend` withdraws the frontend grant of the stack's only record,
 * `services` withdraws the runtime readers of the oldest record and
 * `container` drops the oldest record's secret once it grants nothing. A
 * newer record survives each step unchanged, and must grant `services` or
 * `frontend` access. Throws a TypeError for any other step, and for input
 * `previewRecordPlan` refuses, before or after the step.
 * @param {unknown} prNumber
 * @param {unknown} deployments
 * @param {unknown} remove
 */
export const previewRecordRemoval = (prNumber, deployments, remove) => {
  if (typeof remove !== "string" || !Object.hasOwn(recordRemovals, remove)) return refuseRecordRemoval();
  const [from, to] = recordRemovals[/** @type {keyof typeof recordRemovals} */ (remove)];
  const before = previewRecordPlan(prNumber, deployments);
  const [oldest, ...newer] = before.records.map(({ deploymentId, phase }) => ({ deploymentId, phase }));
  if (oldest?.phase !== from || newer.some(({ phase }) => phase === "empty")) return refuseRecordRemoval();
  const after = previewRecordPlan(prNumber, to === undefined ? newer : [{ deploymentId: oldest.deploymentId, phase: to }, ...newer]);
  const kept = new Set(after.logicalIds);
  const retired = before.logicalIds.filter((id) => !kept.has(id));
  return deepFreeze({ before, after, retired });
};

/**
 * A fully qualified Secret Manager name may identify the sandbox by its
 * project ID or number. A short ID alone cannot establish the project.
 * @param {unknown} name
 */
export const sandboxSecretIdFromName = (name) => {
  if (typeof name !== "string") return undefined;
  const match = /^projects\/([a-z0-9-]+)\/secrets\/([A-Za-z0-9_-]{1,255})$/.exec(name);
  if (!match || (match[1] !== project && match[1] !== projectNumber)) {
    return undefined;
  }
  return match[2];
};

const mapValues = (record, map) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(value)])
  );

/**
 * Every sandbox resource name one PR's environment owns. Fails rather than
 * return a name that breaks a provider's naming rules.
 * @param {{ repositoryId: string | number, prNumber: string | number }} scope
 */
export const previewEnvironmentResources = (scope) => {
  const id = previewEnvironmentId(scope);
  const services = mapValues(serviceSuffixes, (suffix) => `${id}-${suffix}`);
  const accounts = mapValues(accountSuffixes, (suffix) => `${id}-${suffix}`);
  const queues = mapValues(
    previewEnvironmentQueueTopics,
    (suffix) => `${id}-${suffix}`
  );
  for (const name of Object.values(services)) {
    if (name.length > maxServiceName) {
      throw new PreviewEnvironmentError("Service name is too long.");
    }
  }
  for (const name of Object.values(accounts)) {
    requireMatch(serviceAccountPattern, name, "service account ID");
  }
  for (const name of Object.values(queues)) {
    requireMatch(queuePattern, name, "queue ID");
  }
  return {
    environment_id: id,
    repository_id: String(scope.repositoryId),
    pr_number: String(scope.prNumber),
    project,
    region,
    services,
    service_origins: mapValues(
      services,
      (name) => `https://${name}-${projectNumber}.${region}.run.app`
    ),
    service_accounts: mapValues(
      accounts,
      (name) => `${name}@${project}.iam.gserviceaccount.com`
    ),
    queues,
    secret_prefix: `${id}-`,
    state: { ...previewEnvironmentState, stage: id },
    image_repository: previewImageRegistry(id).image,
    labels: {
      [previewEnvironmentLabels.environment]: id,
      [previewEnvironmentLabels.repository]: String(scope.repositoryId),
      [previewEnvironmentLabels.pr]: String(scope.prNumber),
    },
  };
};

/**
 * Alchemy's ArtifactRegistry.Repository props across all heads of one PR.
 * The provider adds its own stack, stage and logical ID labels on apply.
 * @param {{ repositoryId: string | number, prNumber: string | number }} scope
 */
export const previewRegistryProps = (scope) => {
  const resources = previewEnvironmentResources(scope);
  return {
    repositoryId: previewImageRegistry(resources.environment_id).id,
    location: region,
    format: "DOCKER",
    mode: "STANDARD_REPOSITORY",
    labels: resources.labels,
    dockerConfig: { immutableTags: true },
  };
};

/** Cloud Run tags and revision names share the same commit prefix.
 * @param {string} headSha
 */
export const previewRevisionTag = (headSha) => {
  requireMatch(shaPattern, headSha, "head SHA");
  return `c-${headSha.slice(0, 16)}`;
};

/**
 * The immutable version of a PR's environment at one head. It depends on the
 * environment and the SHA only, never on flows, labels or the head ref.
 * @param {string} environmentId
 * @param {string} headSha
 */
export const previewEnvironmentVersion = (environmentId, headSha) => {
  requireMatch(environmentIdPattern, environmentId, "environment ID");
  const revision = previewRevisionTag(headSha);
  return {
    head_sha: headSha,
    image_tag: `${environmentId}-${headSha}`,
    revision_tag: revision,
  };
};

/**
 * What follows the PR's live head ref rather than its number. The preview
 * branch lease and the Vercel Git branch are the head ref itself; the Neon
 * integration owns `preview/<head ref>` and creates and deletes it.
 * @param {string} headRef
 */
export const previewEnvironmentBranch = (headRef) => {
  if (
    typeof headRef !== "string" ||
    headRef.length === 0 ||
    headRef.length > 255 ||
    headRef === "main" ||
    headRef === "e2e/nightly" ||
    headRef.startsWith("refs/")
  ) {
    throw new PreviewEnvironmentError("Invalid head ref.");
  }
  return {
    head_ref: headRef,
    lease_branch: headRef,
    vercel_git_branch: headRef,
    neon_branch_name: `preview/${headRef}`,
    backend_branch_tag: previewBackendBranchTag(headRef),
  };
};

/**
 * The environment a validated preview request asks for. Derive it from a
 * request the trusted resolver read from the live PR, never from one a caller
 * supplies.
 * @param {{ repository_id: string | number, pr_number: string | number, head_sha: string, head_ref: string }} request
 */
export const desiredPreviewEnvironment = (request) => {
  const resources = previewEnvironmentResources({
    repositoryId: request.repository_id,
    prNumber: request.pr_number,
  });
  return {
    schema: previewEnvironmentSchema,
    environment_id: resources.environment_id,
    resources,
    version: previewEnvironmentVersion(
      resources.environment_id,
      request.head_sha
    ),
    branch: previewEnvironmentBranch(request.head_ref),
  };
};
