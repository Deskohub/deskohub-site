import { expect, test } from "bun:test";
import { basename } from "node:path";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Schema from "effect/Schema";
import { sandboxServiceAccount } from "../src/config/stack-config.test-utils";
import {
  type PreviewInvokerPolicy,
  type PreviewQueueReadback,
  type PreviewServiceReadback,
  type PreviewStackStateRow,
  previewCacheQueue,
  previewQueueName,
} from "../src/preview/preview-deployment";
import {
  previewReadback,
  previewReadbackSnapshot,
} from "../src/preview/preview-readback.test-utils";
import {
  PreviewDotyposVariable,
  PreviewGoogleCalendarVariable,
  type PreviewRole,
  PreviewTarget,
  previewAutomationQueues,
  previewCacheInvokerGrants,
  previewCacheStackResourceIds,
  previewCacheStackResources,
  previewDatabaseSecret,
  previewImageRepository,
  previewNeonBranchLabel,
  previewPilotLabel,
  previewProject,
  previewRegion,
  previewRevision,
  previewRoles,
  previewRuntimeAccounts,
  previewServiceOrigin,
  previewServices,
  previewStackStateKey,
  previewStateBucket,
  previewWorkerTag,
  stackManagedTasksInvoker,
} from "../src/preview/preview-services";
import {
  checkPreviewReadiness,
  cleanupPreview,
  deployPreview,
  type PreviewRuntime,
  previewCandidateFrom,
  seedPreview,
} from "./backend-preview";

// Every request and command below goes to an in-memory sandbox. Nothing here
// reaches GitHub, Google Cloud, Alchemy or gcloud.

type Policy = typeof PreviewInvokerPolicy.Type;
type QueueFixture = {
  readonly queue: typeof PreviewQueueReadback.Type;
  readonly policy: Policy;
  readonly tasks: readonly unknown[];
  readonly nextPageToken?: string;
};

type Sandbox = {
  pull: { state: "open" | "closed"; sha: string };
  readonly services: Map<PreviewRole, PreviewServiceReadback>;
  readonly servicePolicies: Map<string, Policy>;
  readonly invokerPolicies: Map<string, Policy>;
  readonly queues: Map<string, QueueFixture>;
  readonly stateRows: Map<string, PreviewStackStateRow>;
  readonly secretVersions: { name: string; state: string }[];
  readonly images: { version: string }[];
  /** Applied targets, in order. */
  readonly applied: PreviewTarget[];
  /** Every request as `METHOD url` and every command as `run tool args`. */
  readonly calls: string[];
  /** Runs after the fake Alchemy changed the sandbox, to model drift. */
  afterStack?: (sandbox: Sandbox) => void;
};

const pilot = {
  pr: "8",
  sha: "b".repeat(40),
  ref: "feature/generation",
  neonBranch: "br-synthetic-test-branch",
};
const githubToken = "synthetic-github-token";
const googleToken = "synthetic-google-token";
const databaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-preview-123456.eu-central-1.aws.neon.tech/synthetic";
const tasksInvoker = sandboxServiceAccount("synthetic-tasks", previewProject);
const schedulerInvoker = sandboxServiceAccount(
  "synthetic-scheduler",
  previewProject
);
const cacheInvoker = sandboxServiceAccount("synthetic-cache", previewProject);

const deployEnvironment = {
  GH_TOKEN: githubToken,
  GOOGLE_ACCESS_TOKEN: googleToken,
  GOOGLE_PROJECT_ID: previewProject,
  PREVIEW_DATABASE_URL: databaseUrl,
  VERCEL_DEPLOYMENT_ID: "dpl_synthetic",
  IMAGE_REF: `${previewImageRepository}@sha256:${"0".repeat(64)}`,
  PREVIEW_SIGNING_SECRET_VERSION: "1",
  PREVIEW_PUBLIC_ORIGIN: "https://synthetic-preview.vercel.app",
};
const invokerEnvironment = {
  PREVIEW_TASKS_INVOKER_EMAIL: tasksInvoker,
  PREVIEW_SCHEDULER_INVOKER_EMAIL: schedulerInvoker,
};
const automationEnvironment = {
  ...invokerEnvironment,
  PREVIEW_WORKER_PROVIDERS: "enabled",
  PREVIEW_AUTOMATION_QUEUE: previewAutomationQueues.manual,
  ...Object.fromEntries(
    [
      ...PreviewDotyposVariable.literals,
      ...PreviewGoogleCalendarVariable.literals,
    ].map((name, index) => [`PREVIEW_${name}_VERSION`, String(index + 1)])
  ),
};
const cacheEnvironment = {
  PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION: "31",
  PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL: cacheInvoker,
};

/** A generation of the same pilot from an earlier commit. */
const previousTarget = (
  environment: Record<string, string> = {}
): PreviewTarget => {
  const candidate = previewCandidateFrom(
    { ...deployEnvironment, ...environment },
    {
      pilot,
      workerBaseOrigin: previewServiceOrigin("tasks-worker"),
      databaseEndpoint: previewDatabaseEndpoint(databaseUrl),
    }
  );
  return {
    ...candidate,
    binding: {
      ...candidate.binding,
      commitSha: "a".repeat(40),
      deploymentId: "dpl_previous",
    },
    publicOrigin: "https://synthetic-previous.vercel.app",
    databaseVersion: "5",
  };
};

const member = (email: string) => `serviceAccount:${email}`;
const grant = (role: string, emails: readonly string[]) => ({
  role,
  members: emails.map(member),
});
const addGrant = (
  policies: Map<string, Policy>,
  key: string,
  role: string,
  emails: readonly string[]
) =>
  policies.set(key, {
    bindings: [...(policies.get(key)?.bindings ?? []), grant(role, emails)],
  });

const queueFixture = (
  queueId: string,
  enqueuers: readonly string[],
  tasks: readonly unknown[] = []
): QueueFixture => ({
  queue: { name: previewQueueName(queueId), state: "RUNNING" },
  policy: { bindings: [grant("roles/cloudtasks.enqueuer", enqueuers)] },
  tasks,
});
const cacheQueueRow: PreviewStackStateRow = {
  status: "created",
  attr: { name: previewQueueName(previewCacheQueue.queueId) },
};
/** What the stack itself creates and removes for a generation. */
const applyStack = (sandbox: Sandbox, target: PreviewTarget | undefined) => {
  sandbox.services.clear();
  if (target) {
    for (const [role, service] of previewReadbackSnapshot(target)) {
      sandbox.services.set(role, service);
    }
  }
  const cache = target?.cacheInvalidation;
  if (!cache) {
    if (sandbox.stateRows.has(previewCacheStackResources.queue)) {
      sandbox.queues.delete(previewCacheQueue.queueId);
      for (const id of previewCacheStackResourceIds)
        sandbox.stateRows.delete(id);
    }
    return;
  }
  const queue = sandbox.queues.get(previewCacheQueue.queueId);
  sandbox.queues.set(previewCacheQueue.queueId, {
    ...queueFixture(previewCacheQueue.queueId, previewCacheQueue.enqueuers),
    tasks: queue?.tasks ?? [],
  });
  sandbox.stateRows.set(previewCacheStackResources.queue, cacheQueueRow);
  addGrant(
    sandbox.invokerPolicies,
    cache.invokerEmail,
    "roles/iam.serviceAccountUser",
    previewCacheQueue.enqueuers
  );
  const managed = stackManagedTasksInvoker(target);
  if (!managed) return;
  addGrant(sandbox.servicePolicies, "tasks-worker", "roles/run.invoker", [
    managed,
  ]);
  sandbox.stateRows.set(previewCacheStackResources.tasksInvoker, {
    status: "created",
    props: { member: member(managed) },
  });
  for (const id of previewCacheInvokerGrants) {
    sandbox.stateRows.set(id, {
      status: "created",
      props: {
        name: `projects/${previewProject}/serviceAccounts/${managed}`,
      },
    });
  }
};

/** A sandbox whose services run `previous`, with the operator's grants. */
const sandboxOf = (
  previous: PreviewTarget,
  pull: Sandbox["pull"] = { state: "open", sha: pilot.sha }
): Sandbox => {
  const sandbox: Sandbox = {
    pull,
    services: new Map(),
    servicePolicies: new Map(),
    invokerPolicies: new Map(),
    queues: new Map(),
    stateRows: new Map(),
    secretVersions: [],
    images: [],
    applied: [],
    calls: [],
  };
  applyStack(sandbox, previous);
  if (previous.workerInvokers) {
    const policies = sandbox.servicePolicies;
    addGrant(policies, "tasks-worker", "roles/run.invoker", [tasksInvoker]);
    addGrant(policies, "scheduler-worker", "roles/run.invoker", [
      schedulerInvoker,
    ]);
  }
  return sandbox;
};

/** The operator-provisioned automation queue and its act-as grant. */
const provisionAutomationQueue = (
  sandbox: Sandbox,
  tasks: readonly unknown[] = [],
  nextPageToken?: string
) => {
  sandbox.queues.set(previewAutomationQueues.manual, {
    ...queueFixture(
      previewAutomationQueues.manual,
      [previewRuntimeAccounts.worker],
      tasks
    ),
    nextPageToken,
  });
  addGrant(
    sandbox.invokerPolicies,
    tasksInvoker,
    "roles/iam.serviceAccountUser",
    [previewRuntimeAccounts.worker]
  );
};

const repositoryUrl = "https://api.github.com/repos/Deskohub/deskohub-site";
const servicesUrl = `https://run.googleapis.com/v2/projects/${previewProject}/locations/${previewRegion}/services`;
const tasksUrl = `https://cloudtasks.googleapis.com/v2/projects/${previewProject}/locations/${previewRegion}/queues`;
const iamUrl = `https://iam.googleapis.com/v1/projects/${previewProject}/serviceAccounts`;
const stateUrl = `https://storage.googleapis.com/storage/v1/b/${previewStateBucket}/o`;
/** The older sandbox service that held the pilot API name is never touched. */
const touchesRetiredApi = (sandbox: Sandbox) =>
  sandbox.calls.some((call) => call.includes("workspace-api-preview"));
const roleOf = (service: string) =>
  previewRoles.find((role) => previewServices[role] === service);
const found = <T extends object>(body: T | undefined) =>
  body === undefined
    ? new Response(null, { status: 404 })
    : Response.json(body);

/** Answer one request the way GitHub and Google Cloud would. */
const route = (sandbox: Sandbox, method: string, url: string) => {
  const get = method === "GET";
  if (get && url === `${repositoryUrl}/pulls/${pilot.pr}`) {
    return Response.json({
      state: sandbox.pull.state,
      draft: false,
      head: { ref: pilot.ref, sha: sandbox.pull.sha, repo: { id: 1015951989 } },
    });
  }
  if (get && url === `${servicesUrl}?pageSize=100&pageToken=`) {
    return Response.json({
      services: [...sandbox.services.values()].map(({ trafficStatuses }) => ({
        trafficStatuses,
      })),
    });
  }
  const service = url.match(`^${servicesUrl}/([a-z-]+)(:getIamPolicy)?$`);
  const role = service && roleOf(service[1] ?? "");
  // Cloud Run reads IAM policies with GET.
  if (get && role) {
    return service[2]
      ? Response.json(sandbox.servicePolicies.get(role) ?? {})
      : found(sandbox.services.get(role));
  }
  const queue = url.match(
    `^${tasksUrl}/([a-z-]+)(:getIamPolicy|/tasks\\?pageSize=1)?$`
  );
  if (queue) {
    const fixture = sandbox.queues.get(queue[1] ?? "");
    if (get && queue[2] === undefined) return found(fixture?.queue);
    if (get && queue[2]?.startsWith("/tasks")) {
      return found(
        fixture && {
          tasks: fixture.tasks,
          nextPageToken: fixture.nextPageToken,
        }
      );
    }
    if (method === "POST" && queue[2] === ":getIamPolicy") {
      return found(fixture?.policy);
    }
  }
  const invoker = url.match(`^${iamUrl}/([^/:]+):getIamPolicy$`);
  if (method === "POST" && invoker) {
    return Response.json(sandbox.invokerPolicies.get(invoker[1] ?? "") ?? {});
  }
  const object = url.match(`^${stateUrl}/([^?]+)\\?alt=media$`);
  if (get && object) {
    const key = decodeURIComponent(object[1] ?? "");
    return found(
      previewCacheStackResourceIds
        .filter((id) => previewStackStateKey(id) === key)
        .map((id) => sandbox.stateRows.get(id))[0]
    );
  }
  throw new Error(`Unexpected ${method} ${url}`);
};

const gcloudSuffix = [`--project=${previewProject}`, "--quiet"];
const secretPrefix = `projects/${previewProject}/secrets/${previewDatabaseSecret}/versions`;

/** Run the fake Alchemy or gcloud command against the sandbox. */
const command = (
  sandbox: Sandbox,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  input: string | undefined
) => {
  const [program = "", ...rest] = args;
  const tool = basename(program);
  sandbox.calls.push(`run ${tool} ${rest.join(" ")}`);
  if (tool === "alchemy") {
    expect(rest.slice(1)).toEqual([
      "backend-preview.alchemy.ts",
      "--stage",
      "preview",
      "--yes",
      "--no-input",
    ]);
    const target =
      rest[0] === "deploy" && env.WORKSPACE_PREVIEW_TARGET !== undefined
        ? Schema.decodeUnknownSync(PreviewTarget)(
            JSON.parse(env.WORKSPACE_PREVIEW_TARGET ?? "")
          )
        : undefined;
    if (rest[0] === "destroy") {
      expect(env.WORKSPACE_PREVIEW_TARGET).toBeUndefined();
    }
    if (target) sandbox.applied.push(target);
    applyStack(sandbox, target);
    // A targetless deploy is the seed: every service converges on its seed.
    if (rest[0] === "deploy" && !target) {
      for (const [role, service] of previewReadbackSnapshot()) {
        sandbox.services.set(role, service);
      }
    }
    sandbox.afterStack?.(sandbox);
    return "";
  }
  expect(tool).toBe("gcloud");
  expect(rest.slice(-2)).toEqual(gcloudSuffix);
  const line = rest.slice(0, -2).join(" ");
  if (
    line ===
    `secrets versions add ${previewDatabaseSecret} --data-file=- --format=value(name.basename())`
  ) {
    // The connection string reaches gcloud only on standard input.
    expect(input).toBe(databaseUrl);
    sandbox.secretVersions.push({
      name: `${secretPrefix}/7`,
      state: "ENABLED",
    });
    return "7\n";
  }
  expect(input).toBeUndefined();
  if (line === `secrets versions list ${previewDatabaseSecret} --format=json`) {
    return JSON.stringify(sandbox.secretVersions);
  }
  const destroyed = line.match(
    `^secrets versions destroy ([0-9]+) --secret=${previewDatabaseSecret}$`
  );
  if (destroyed) {
    const version = sandbox.secretVersions.find(
      ({ name }) => name === `${secretPrefix}/${destroyed[1]}`
    );
    if (version) version.state = "DESTROYED";
    return "";
  }
  if (
    line ===
    `artifacts docker images list ${previewImageRepository} --format=json`
  ) {
    return JSON.stringify(sandbox.images);
  }
  const deleted = line.match(
    `^artifacts docker images delete ${previewImageRepository}@(sha256:[0-9a-f]{64}) --delete-tags$`
  );
  if (deleted) {
    sandbox.images.splice(
      sandbox.images.findIndex(({ version }) => version === deleted[1]),
      1
    );
    return "";
  }
  throw new Error(`Unexpected command ${line}`);
};

const runtimeOf = (
  sandbox: Sandbox,
  environment: Record<string, string> = {}
): PreviewRuntime => ({
  env: { ...deployEnvironment, ...environment },
  request: async (url, init) => {
    const method = init.method ?? "GET";
    sandbox.calls.push(`${method} ${url}`);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe(
      `Bearer ${url.startsWith(repositoryUrl) ? githubToken : googleToken}`
    );
    return route(sandbox, method, url);
  },
  spawn: async ({ args, env, input }) => {
    // Commands never inherit the connection string or the GitHub token.
    expect(env.PREVIEW_DATABASE_URL).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    return { exitCode: 0, stdout: command(sandbox, args, env, input) };
  },
});

const commands = (sandbox: Sandbox) =>
  sandbox.calls.filter((call) => call.startsWith("run "));
const indexOf = (sandbox: Sandbox, call: string, from = 0) => {
  const index = sandbox.calls.indexOf(call, from);
  expect({ call, found: index >= 0 }).toEqual({ call, found: true });
  return index;
};
const lastIndexOf = (sandbox: Sandbox, call: string) => {
  const index = sandbox.calls.lastIndexOf(call);
  expect({ call, found: index >= 0 }).toEqual({ call, found: true });
  return index;
};

const pullRead = `GET ${repositoryUrl}/pulls/${pilot.pr}`;
const serviceRead = (role: PreviewRole) =>
  `GET ${servicesUrl}/${previewServices[role]}`;
const servicePolicyRead = (role: PreviewRole) =>
  `GET ${servicesUrl}/${previewServices[role]}:getIamPolicy`;
const tasksRead = (queueId: string) =>
  `GET ${tasksUrl}/${queueId}/tasks?pageSize=1`;
const queueRead = (queueId: string) => `GET ${tasksUrl}/${queueId}`;
const queuePolicyRead = (queueId: string) =>
  `POST ${tasksUrl}/${queueId}:getIamPolicy`;
const invokerPolicyRead = (email: string) =>
  `POST ${iamUrl}/${email}:getIamPolicy`;
const stateRead = (id: string) =>
  `GET ${stateUrl}/${encodeURIComponent(previewStackStateKey(id))}?alt=media`;
const addVersion = `run gcloud secrets versions add ${previewDatabaseSecret} --data-file=- --format=value(name.basename()) ${gcloudSuffix.join(" ")}`;
const alchemyRun = (operation: "deploy" | "destroy") =>
  `run alchemy ${operation} backend-preview.alchemy.ts --stage preview --yes --no-input`;

test("a deploy adds a database version and applies only after every read-only check, then verifies the generation", async () => {
  const sandbox = sandboxOf(previousTarget());
  const summary = await deployPreview(pilot, runtimeOf(sandbox));

  expect(commands(sandbox)).toEqual([addVersion, alchemyRun("deploy")]);
  const [target] = sandbox.applied;
  if (!target) throw new Error("The deploy applied no target");
  expect(target.databaseVersion).toBe("7");
  expect(target.binding.commitSha).toBe(pilot.sha);
  expect(summary).toBe(
    `Preview commit ${pilot.sha} serves through ${previewRevision("api", target)} with worker tag ${previewWorkerTag(target)}`
  );
  const added = indexOf(sandbox, addVersion);
  const applied = indexOf(sandbox, alchemyRun("deploy"));
  // The pilot fence is read again just before each change.
  expect(sandbox.calls[added - 1]).toBe(pullRead);
  expect(sandbox.calls[applied - 1]).toBe(pullRead);
  for (const read of [
    `GET ${servicesUrl}?pageSize=100&pageToken=`,
    stateRead(previewCacheStackResources.queue),
    queueRead(previewCacheQueue.queueId),
    ...previewRoles.map(servicePolicyRead),
  ]) {
    expect(indexOf(sandbox, read)).toBeLessThan(added);
  }
  for (const role of previewRoles) {
    indexOf(sandbox, servicePolicyRead(role), applied);
    indexOf(sandbox, serviceRead(role), applied);
  }
  expect(sandbox.calls.at(-1)).toBe(pullRead);
  expect(touchesRetiredApi(sandbox)).toBe(false);
  // No queue is named, so none is drained.
  expect(sandbox.calls.some((call) => call.includes("/tasks?"))).toBe(false);
  // Only IAM policy reads on Cloud Tasks and IAM use POST.
  for (const call of sandbox.calls.filter((call) => !call.startsWith("run "))) {
    const [method, url = ""] = call.split(" ");
    expect({ url, method }).toEqual({
      url,
      method:
        url.endsWith(":getIamPolicy") && !url.startsWith(servicesUrl)
          ? "POST"
          : "GET",
    });
  }
});

test("an exact retry reuses the applied database version instead of adding one", async () => {
  const sandbox = sandboxOf(previousTarget());
  await deployPreview(pilot, runtimeOf(sandbox));
  sandbox.calls.length = 0;
  await deployPreview(pilot, runtimeOf(sandbox));
  expect(commands(sandbox)).toEqual([alchemyRun("deploy")]);
  expect(sandbox.applied.map(({ databaseVersion }) => databaseVersion)).toEqual(
    ["7", "7"]
  );
});

test("the pilot fence stops a deploy or cleanup before it reads the sandbox", async () => {
  for (const [operation, pull] of [
    [deployPreview, { state: "closed", sha: pilot.sha }],
    [deployPreview, { state: "open", sha: "c".repeat(40) }],
    [cleanupPreview, { state: "open", sha: pilot.sha }],
  ] as const) {
    const sandbox = sandboxOf(previousTarget(), pull);
    await expect(operation(pilot, runtimeOf(sandbox))).rejects.toThrow(
      "moved or changed state"
    );
    expect(sandbox.calls).toEqual([pullRead]);
  }
});

test("pending manual queue tasks stop a deploy before the database version and apply", async () => {
  for (const [tasks, nextPageToken] of [
    [[{}], undefined],
    [[], "more"],
  ] as const) {
    const sandbox = sandboxOf(previousTarget(invokerEnvironment));
    provisionAutomationQueue(sandbox, tasks, nextPageToken);
    await expect(
      deployPreview(pilot, runtimeOf(sandbox, automationEnvironment))
    ).rejects.toThrow("A manual preview queue has not drained");
    indexOf(sandbox, tasksRead(previewAutomationQueues.manual));
    expect(commands(sandbox)).toEqual([]);
  }

  // A drained queue is checked again with its grants after the apply.
  const sandbox = sandboxOf(previousTarget(invokerEnvironment));
  provisionAutomationQueue(sandbox);
  await deployPreview(pilot, runtimeOf(sandbox, automationEnvironment));
  const applied = indexOf(sandbox, alchemyRun("deploy"));
  expect(
    indexOf(sandbox, tasksRead(previewAutomationQueues.manual))
  ).toBeLessThan(indexOf(sandbox, addVersion));
  for (const read of [
    queueRead(previewAutomationQueues.manual),
    queuePolicyRead(previewAutomationQueues.manual),
    invokerPolicyRead(tasksInvoker),
  ]) {
    expect(indexOf(sandbox, read)).toBeLessThan(applied);
    indexOf(sandbox, read, applied);
  }
});

test("cleanup drains a manual queue the services still name, before removing anything", async () => {
  const previous = previousTarget(automationEnvironment);
  const sandbox = sandboxOf(previous, { state: "closed", sha: pilot.sha });
  provisionAutomationQueue(sandbox, [{}]);
  // Cleanup reads no protected setting: the services name the queue.
  await expect(cleanupPreview(pilot, runtimeOf(sandbox))).rejects.toThrow(
    "has not drained"
  );
  expect(commands(sandbox)).toEqual([]);
  expect(sandbox.services.size).toBe(previewRoles.length);
});

test("operator grants are read again after the apply", async () => {
  const drifts: readonly [string, (sandbox: Sandbox) => void][] = [
    [
      "Cannot confirm the approved tasks-worker preview invoker",
      (sandbox) => sandbox.servicePolicies.set("tasks-worker", {}),
    ],
    [
      "The api preview service has a public IAM binding",
      (sandbox) =>
        sandbox.servicePolicies.set("api", {
          bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
        }),
    ],
    [
      "Cannot confirm the manual preview runtimes may enqueue automation units",
      (sandbox) => {
        const queue = sandbox.queues.get(previewAutomationQueues.manual);
        if (queue) {
          sandbox.queues.set(previewAutomationQueues.manual, {
            ...queue,
            policy: {},
          });
        }
      },
    ],
    [
      "Cannot confirm the manual preview runtimes may act as the tasks invoker",
      (sandbox) => sandbox.invokerPolicies.set(tasksInvoker, {}),
    ],
    [
      "Generation did not converge on the api preview service",
      (sandbox) => {
        const api = sandbox.services.get("api");
        if (api) sandbox.services.set("api", { ...api, reconciling: true });
      },
    ],
  ];
  for (const [message, drift] of drifts) {
    const sandbox = sandboxOf(previousTarget(invokerEnvironment));
    provisionAutomationQueue(sandbox);
    sandbox.afterStack = drift;
    await expect(
      deployPreview(pilot, runtimeOf(sandbox, automationEnvironment))
    ).rejects.toThrow(message);
    expect(commands(sandbox)).toEqual([addVersion, alchemyRun("deploy")]);
  }
});

test("cache delivery requires the stack to record its queue and grant both runtimes after the apply", async () => {
  const success = sandboxOf(previousTarget());
  await deployPreview(pilot, runtimeOf(success, cacheEnvironment));
  const applied = indexOf(success, alchemyRun("deploy"));
  for (const read of [
    queuePolicyRead(previewCacheQueue.queueId),
    invokerPolicyRead(cacheInvoker),
    stateRead(previewCacheStackResources.queue),
  ]) {
    indexOf(success, read, applied);
  }
  // The first opt-in finds no queue, so nothing drains.
  expect(success.calls).not.toContain(tasksRead(previewCacheQueue.queueId));

  const drifts: readonly [string, (sandbox: Sandbox) => void][] = [
    [
      "The preview stack did not record its cache invalidation queue",
      (sandbox) => sandbox.stateRows.delete(previewCacheStackResources.queue),
    ],
    [
      "Cannot confirm the manual preview runtimes may enqueue cache invalidation",
      (sandbox) => {
        const queue = sandbox.queues.get(previewCacheQueue.queueId);
        if (queue) {
          sandbox.queues.set(previewCacheQueue.queueId, {
            ...queue,
            policy: {},
          });
        }
      },
    ],
    [
      "Cannot confirm the manual preview runtimes may act as the tasks invoker",
      (sandbox) => sandbox.invokerPolicies.set(cacheInvoker, {}),
    ],
  ];
  for (const [message, drift] of drifts) {
    const sandbox = sandboxOf(previousTarget());
    sandbox.afterStack = drift;
    await expect(
      deployPreview(pilot, runtimeOf(sandbox, cacheEnvironment))
    ).rejects.toThrow(message);
    expect(commands(sandbox)).toEqual([addVersion, alchemyRun("deploy")]);
  }
});

test("the stack's cache queue drains before an opt-out, and the opt-out must remove it", async () => {
  const pending = sandboxOf(previousTarget(cacheEnvironment));
  pending.queues.set(previewCacheQueue.queueId, {
    ...queueFixture(previewCacheQueue.queueId, previewCacheQueue.enqueuers),
    tasks: [{}],
  });
  await expect(deployPreview(pilot, runtimeOf(pending))).rejects.toThrow(
    "has not drained"
  );
  expect(commands(pending)).toEqual([]);

  const drained = sandboxOf(previousTarget(cacheEnvironment));
  await deployPreview(pilot, runtimeOf(drained));
  expect(indexOf(drained, tasksRead(previewCacheQueue.queueId))).toBeLessThan(
    indexOf(drained, addVersion)
  );
  expect(drained.queues.has(previewCacheQueue.queueId)).toBe(false);
  // The removal is confirmed by a read after the apply.
  expect(
    lastIndexOf(drained, queueRead(previewCacheQueue.queueId))
  ).toBeGreaterThan(indexOf(drained, alchemyRun("deploy")));

  const leftBehind = sandboxOf(previousTarget(cacheEnvironment));
  leftBehind.afterStack = (sandbox) =>
    sandbox.queues.set(
      previewCacheQueue.queueId,
      queueFixture(previewCacheQueue.queueId, previewCacheQueue.enqueuers)
    );
  await expect(deployPreview(pilot, runtimeOf(leftBehind))).rejects.toThrow(
    "The preview cache invalidation queue was left behind"
  );
});

test("another owner's sandbox cache queue is never drained, adopted or removed", async () => {
  const foreign = (sandbox: Sandbox) => {
    sandbox.queues.set(previewCacheQueue.queueId, {
      ...queueFixture(previewCacheQueue.queueId, []),
      tasks: [{}],
    });
    return sandbox;
  };

  const adopt = foreign(sandboxOf(previousTarget()));
  await expect(
    deployPreview(pilot, runtimeOf(adopt, cacheEnvironment))
  ).rejects.toThrow(
    "The sandbox cache invalidation queue belongs to another owner"
  );
  expect(commands(adopt)).toEqual([]);

  const deployed = foreign(sandboxOf(previousTarget()));
  await deployPreview(pilot, runtimeOf(deployed));

  const cleaned = foreign(
    sandboxOf(previousTarget(), { state: "closed", sha: pilot.sha })
  );
  await cleanupPreview(pilot, runtimeOf(cleaned));

  for (const sandbox of [deployed, cleaned]) {
    expect(sandbox.calls).not.toContain(tasksRead(previewCacheQueue.queueId));
    expect(sandbox.queues.get(previewCacheQueue.queueId)?.tasks).toEqual([{}]);
  }
});

const imageDigests = [`sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`];
const closedSandbox = (previous: PreviewTarget) => {
  const sandbox = sandboxOf(previous, { state: "closed", sha: pilot.sha });
  sandbox.secretVersions.push(
    { name: `${secretPrefix}/1`, state: "ENABLED" },
    { name: `${secretPrefix}/2`, state: "DESTROYED" },
    { name: `${secretPrefix}/3`, state: "DISABLED" }
  );
  sandbox.images.push(...imageDigests.map((version) => ({ version })));
  return sandbox;
};

test("cleanup drains the stack's queue, destroys the stack and confirms the removal before purging secrets and images", async () => {
  const sandbox = closedSandbox(previousTarget(cacheEnvironment));
  expect(await cleanupPreview(pilot, runtimeOf(sandbox))).toBe(
    "Preview services, database secret versions and pilot images were removed"
  );
  expect(commands(sandbox)).toEqual([
    alchemyRun("destroy"),
    `run gcloud secrets versions list ${previewDatabaseSecret} --format=json ${gcloudSuffix.join(" ")}`,
    ...["1", "3"].map(
      (version) =>
        `run gcloud secrets versions destroy ${version} --secret=${previewDatabaseSecret} ${gcloudSuffix.join(" ")}`
    ),
    `run gcloud artifacts docker images list ${previewImageRepository} --format=json ${gcloudSuffix.join(" ")}`,
    ...imageDigests.map(
      (digest) =>
        `run gcloud artifacts docker images delete ${previewImageRepository}@${digest} --delete-tags ${gcloudSuffix.join(" ")}`
    ),
  ]);
  const destroyed = indexOf(sandbox, alchemyRun("destroy"));
  expect(indexOf(sandbox, tasksRead(previewCacheQueue.queueId))).toBeLessThan(
    destroyed
  );
  expect(touchesRetiredApi(sandbox)).toBe(false);
  const purged =
    destroyed +
    1 +
    sandbox.calls
      .slice(destroyed + 1)
      .findIndex((call) => call.startsWith("run gcloud"));
  for (const read of [
    ...previewRoles.map(serviceRead),
    queueRead(previewCacheQueue.queueId),
  ]) {
    const index = indexOf(sandbox, read, destroyed);
    expect(index).toBeLessThan(purged);
  }
  expect(sandbox.services.size).toBe(0);
  expect(sandbox.queues.size).toBe(0);
  expect(
    sandbox.secretVersions.every(({ state }) => state === "DESTROYED")
  ).toBe(true);
  expect(sandbox.images).toEqual([]);
});

test("cleanup rechecks the closed pilot after draining and before destroy", async () => {
  for (const pull of [
    { state: "open", sha: pilot.sha },
    { state: "closed", sha: "c".repeat(40) },
  ] as const) {
    const sandbox = closedSandbox(previousTarget(cacheEnvironment));
    const runtime = runtimeOf(sandbox);
    await expect(
      cleanupPreview(pilot, {
        ...runtime,
        request: async (url, init) => {
          const response = await runtime.request(url, init);
          if (
            `${init.method} ${url}` === tasksRead(previewCacheQueue.queueId)
          ) {
            sandbox.pull = pull;
          }
          return response;
        },
      })
    ).rejects.toThrow("moved or changed state");
    expect(commands(sandbox)).toEqual([]);
  }
});

test("cleanup stops before purging versions and images if the pilot reopened during destroy", async () => {
  const sandbox = closedSandbox(previousTarget(cacheEnvironment));
  sandbox.afterStack = (current) => {
    current.pull.state = "open";
  };
  await expect(cleanupPreview(pilot, runtimeOf(sandbox))).rejects.toThrow(
    "moved or changed state"
  );
  expect(commands(sandbox)).toEqual([alchemyRun("destroy")]);
});

test("cleanup stops before the destroy while the stack's queue holds tasks", async () => {
  const sandbox = closedSandbox(previousTarget(cacheEnvironment));
  sandbox.queues.set(previewCacheQueue.queueId, {
    ...queueFixture(previewCacheQueue.queueId, previewCacheQueue.enqueuers),
    tasks: [{}],
  });
  await expect(cleanupPreview(pilot, runtimeOf(sandbox))).rejects.toThrow(
    "has not drained"
  );
  expect(commands(sandbox)).toEqual([]);
});

test("cleanup purges no secret or image when the destroy left a service or the stack's queue", async () => {
  const leftovers: readonly [string, (sandbox: Sandbox) => void][] = [
    [
      "Preview cleanup left Cloud Run services behind",
      (sandbox) => sandbox.services.set("api", previewReadback("api")),
    ],
    [
      "The preview cache invalidation queue was left behind",
      (sandbox) =>
        sandbox.queues.set(
          previewCacheQueue.queueId,
          queueFixture(previewCacheQueue.queueId, previewCacheQueue.enqueuers)
        ),
    ],
  ];
  for (const [message, leftover] of leftovers) {
    const sandbox = closedSandbox(previousTarget(cacheEnvironment));
    sandbox.afterStack = leftover;
    await expect(cleanupPreview(pilot, runtimeOf(sandbox))).rejects.toThrow(
      message
    );
    expect(commands(sandbox)).toEqual([alchemyRun("destroy")]);
    expect(sandbox.images).toHaveLength(imageDigests.length);
  }
});

/**
 * The readiness check gets only the workflow's read credentials: no database
 * URL, image, deployment or secret version, and it may run no command.
 */
const readinessRuntime = (sandbox: Sandbox): PreviewRuntime => ({
  ...runtimeOf(sandbox),
  env: {
    GH_TOKEN: githubToken,
    GOOGLE_ACCESS_TOKEN: googleToken,
    GOOGLE_PROJECT_ID: previewProject,
  },
  spawn: () => {
    throw new Error("The readiness check ran a command");
  },
});
const readinessReads = [pullRead, ...previewRoles.map(serviceRead)];
const readinessSummary =
  "Preview services are provisioned for the approved pilot";

test("the readiness check passes on owned or seed services with only reads and changes nothing", async () => {
  const owned = sandboxOf(previousTarget(invokerEnvironment));
  provisionAutomationQueue(owned);
  const seed = sandboxOf(previousTarget());
  for (const [role, service] of previewReadbackSnapshot()) {
    seed.services.set(role, service);
  }
  for (const sandbox of [owned, seed]) {
    const before = structuredClone({
      services: [...sandbox.services],
      queues: [...sandbox.queues],
      stateRows: [...sandbox.stateRows],
    });
    expect(await checkPreviewReadiness(pilot, readinessRuntime(sandbox))).toBe(
      readinessSummary
    );
    expect([...sandbox.calls].sort()).toEqual([...readinessReads].sort());
    expect(sandbox.calls[0]).toBe(pullRead);
    expect(sandbox.calls).toContain(`GET ${servicesUrl}/workspace-api-pilot`);
    expect(touchesRetiredApi(sandbox)).toBe(false);
    expect(sandbox.applied).toEqual([]);
    expect({
      services: [...sandbox.services],
      queues: [...sandbox.queues],
      stateRows: [...sandbox.stateRows],
    }).toEqual(before);
  }
});

const withService =
  (
    role: PreviewRole,
    change: (service: PreviewServiceReadback) => PreviewServiceReadback
  ) =>
  (sandbox: Sandbox) => {
    const service = sandbox.services.get(role);
    if (service) sandbox.services.set(role, change(service));
  };
const unready: readonly [string, (sandbox: Sandbox) => void][] = [
  [
    "Preview services must be provisioned before deploy",
    (sandbox) => sandbox.services.delete("api"),
  ],
  [
    "Preview services must be provisioned before deploy",
    (sandbox) => sandbox.services.delete("tasks-worker"),
  ],
  [
    "Preview services must be provisioned before deploy",
    (sandbox) => sandbox.services.delete("scheduler-worker"),
  ],
  [
    "Preview services must be provisioned before deploy",
    withService("tasks-worker", (service) => ({
      ...service,
      uri: "https://synthetic-other-worker.a.run.app",
      urls: [],
    })),
  ],
  [
    "Preview service is owned by a different pilot or Neon branch",
    withService("api", (service) => ({
      ...service,
      labels: { ...service.labels, [previewPilotLabel]: "p9" },
    })),
  ],
  [
    "Preview service is owned by a different pilot or Neon branch",
    withService("scheduler-worker", (service) => ({
      ...service,
      labels: {
        ...service.labels,
        [previewNeonBranchLabel]: "br-synthetic-other-branch",
      },
    })),
  ],
  [
    "Preview service is changing or its invoker check is disabled",
    withService("api", (service) => ({ ...service, reconciling: true })),
  ],
  [
    "Preview service is changing or its invoker check is disabled",
    withService("tasks-worker", (service) => ({
      ...service,
      invokerIamDisabled: true,
    })),
  ],
];

test("the readiness check and deploy refuse missing, foreign or unsafe services before any change", async () => {
  for (const [message, change] of unready) {
    const checked = sandboxOf(previousTarget());
    change(checked);
    await expect(
      checkPreviewReadiness(pilot, readinessRuntime(checked))
    ).rejects.toThrow(message);
    expect(checked.calls.every((call) => readinessReads.includes(call))).toBe(
      true
    );

    // Deploy repeats the same checks on its own fresh reads.
    const deployed = sandboxOf(previousTarget());
    change(deployed);
    await expect(deployPreview(pilot, runtimeOf(deployed))).rejects.toThrow(
      message
    );
    expect(commands(deployed)).toEqual([]);
  }
});

test("the readiness check stops at the pilot fence, and deploy still requires the approved database", async () => {
  for (const pull of [
    { state: "closed", sha: pilot.sha },
    { state: "open", sha: "c".repeat(40) },
  ] as const) {
    const sandbox = sandboxOf(previousTarget(), pull);
    await expect(
      checkPreviewReadiness(pilot, readinessRuntime(sandbox))
    ).rejects.toThrow("moved or changed state");
    expect(sandbox.calls).toEqual([pullRead]);
  }

  const sandbox = sandboxOf(previousTarget());
  const runtime = runtimeOf(sandbox);
  const { PREVIEW_DATABASE_URL: _, ...withoutDatabase } = runtime.env;
  await expect(
    deployPreview(pilot, { ...runtime, env: withoutDatabase })
  ).rejects.toThrow("The approved preview database is required for deploy");
  expect(commands(sandbox)).toEqual([]);
});

test("cleanup stops before any change when the services move between its two reads", async () => {
  const sandbox = closedSandbox(previousTarget());
  const runtime = runtimeOf(sandbox);
  let apiReads = 0;
  await expect(
    cleanupPreview(pilot, {
      ...runtime,
      request: async (url, init) => {
        const response = await runtime.request(url, init);
        if (
          `${init.method} ${url}` === serviceRead("api") &&
          ++apiReads === 1
        ) {
          // Another generation lands between the two snapshots.
          applyStack(sandbox, {
            ...previousTarget(),
            binding: { ...previousTarget().binding, commitSha: "c".repeat(40) },
          });
        }
        return response;
      },
    })
  ).rejects.toThrow("The preview changed before cleanup");
  expect(commands(sandbox)).toEqual([]);
  expect(sandbox.images).toHaveLength(imageDigests.length);
});

/** Grant rows a paired cache pilot recorded before the stack retained them. */
const recordPairedGrants = (sandbox: Sandbox, removalPolicy?: string) => {
  for (const id of previewCacheInvokerGrants) {
    sandbox.stateRows.set(id, {
      status: "created",
      removalPolicy,
      props: {
        name: `projects/${previewProject}/serviceAccounts/${tasksInvoker}`,
      },
    });
  }
};
const pairedCacheEnvironment = {
  ...invokerEnvironment,
  PREVIEW_CACHE_INVALIDATION_BYPASS_VERSION: "31",
  PREVIEW_CACHE_INVALIDATION_INVOKER_EMAIL: tasksInvoker,
};

test("deploy and cleanup keep the operator's paired invoker grants until the stack retains them", async () => {
  const legacyDeploy = sandboxOf(previousTarget(pairedCacheEnvironment));
  recordPairedGrants(legacyDeploy);
  await expect(
    deployPreview(pilot, runtimeOf(legacyDeploy, invokerEnvironment))
  ).rejects.toThrow("before removing its invoker grants");
  expect(commands(legacyDeploy)).toEqual([]);
  expect(legacyDeploy.calls).not.toContain(
    tasksRead(previewCacheQueue.queueId)
  );

  const legacyCleanup = closedSandbox(previousTarget(pairedCacheEnvironment));
  recordPairedGrants(legacyCleanup);
  await expect(cleanupPreview(pilot, runtimeOf(legacyCleanup))).rejects.toThrow(
    "before removing its invoker grants"
  );
  expect(commands(legacyCleanup)).toEqual([]);

  // Once the rows record the retention, the opt-out and cleanup proceed.
  const retainedDeploy = sandboxOf(previousTarget(pairedCacheEnvironment));
  recordPairedGrants(retainedDeploy, "retain");
  await deployPreview(pilot, runtimeOf(retainedDeploy, invokerEnvironment));
  expect(commands(retainedDeploy)).toEqual([addVersion, alchemyRun("deploy")]);

  const retainedCleanup = closedSandbox(previousTarget(pairedCacheEnvironment));
  recordPairedGrants(retainedCleanup, "retain");
  await cleanupPreview(pilot, runtimeOf(retainedCleanup));
  expect(commands(retainedCleanup)[0]).toBe(alchemyRun("destroy"));
});

const seedEnvironment = {
  GOOGLE_ACCESS_TOKEN: googleToken,
  GOOGLE_PROJECT_ID: previewProject,
};
const seedRuntime = (
  sandbox: Sandbox,
  environment: Record<string, string> = {}
): PreviewRuntime => ({
  ...runtimeOf(sandbox),
  env: { ...seedEnvironment, ...environment },
});
/** A runtime whose state row reads for `logicalId` get `response`. */
const withStateResponse = (
  runtime: PreviewRuntime,
  logicalId: string,
  response: () => Response
): PreviewRuntime => ({
  ...runtime,
  request: async (url, init) => {
    const answer = await runtime.request(url, init);
    return url.startsWith(
      `${stateUrl}/${encodeURIComponent(previewStackStateKey(logicalId))}?`
    )
      ? response()
      : answer;
  },
});
const sandboxState = (sandbox: Sandbox) =>
  structuredClone({
    services: [...sandbox.services],
    servicePolicies: [...sandbox.servicePolicies],
    invokerPolicies: [...sandbox.invokerPolicies],
    queues: [...sandbox.queues],
    stateRows: [...sandbox.stateRows],
  });
/** A sandbox with no generation: the given seed services and no stack rows. */
const seedSandbox = (roles: readonly PreviewRole[]) => {
  const sandbox = sandboxOf(previousTarget());
  sandbox.services.clear();
  const seed = previewReadbackSnapshot();
  for (const role of roles) {
    const service = seed.get(role);
    if (service) sandbox.services.set(role, service);
  }
  return sandbox;
};
// Every logical ID the stack's cache resources declare, at any depth.
const everyCacheRow = [
  ...JSON.stringify(previewCacheStackResources).matchAll(/:"([^"]+)"/g),
].map(([, id]) => id ?? "");
const seedRefusal =
  "The backend preview stack state records cache invalidation resources a seed would remove";

test("the seed reads the state row of every cache resource the stack declares", () => {
  expect(everyCacheRow).toContain(previewCacheStackResources.enqueuer.worker);
  expect(previewCacheStackResourceIds.toSorted()).toEqual<string[]>(
    everyCacheRow.toSorted()
  );
});

test("a local seed with missing, partial or seed services and no cache rows applies without a target, then checks the invoker policies", async () => {
  for (const roles of [[], ["api"], previewRoles] as const) {
    const sandbox = seedSandbox(roles);
    expect(await seedPreview(seedRuntime(sandbox))).toBe(
      "Preview seed services were created"
    );
    expect(commands(sandbox)).toEqual([alchemyRun("deploy")]);
    expect(sandbox.applied).toEqual([]);
    const applied = indexOf(sandbox, alchemyRun("deploy"));
    for (const id of everyCacheRow) {
      expect(indexOf(sandbox, stateRead(id))).toBeLessThan(applied);
    }
    for (const role of previewRoles) {
      expect(indexOf(sandbox, serviceRead(role))).toBeLessThan(applied);
      indexOf(sandbox, servicePolicyRead(role), applied);
    }
    expect(sandbox.services).toEqual(previewReadbackSnapshot());
    // The seed never touches GitHub, a queue or a database version.
    expect(sandbox.calls.some((call) => call.includes(repositoryUrl))).toBe(
      false
    );
    expect(sandbox.calls.some((call) => call.includes(tasksUrl))).toBe(false);
    expect(touchesRetiredApi(sandbox)).toBe(false);
  }
});

test("a local seed refuses before any change while the stack state records any cache resource", async () => {
  const cases: [string, Sandbox][] = everyCacheRow.map((id, index) => {
    const sandbox = seedSandbox(index % 2 ? ["api"] : []);
    sandbox.stateRows.set(id, { status: "created" });
    return [id, sandbox];
  });
  // A cache generation whose services are gone still records its queue,
  // enqueuers and grants, and its queue still holds the operator's tasks.
  const leftover = sandboxOf(previousTarget(cacheEnvironment));
  for (const id of [
    previewCacheStackResources.enqueuer.api,
    previewCacheStackResources.enqueuer.worker,
  ]) {
    leftover.stateRows.set(id, { status: "created" });
  }
  const queue = leftover.queues.get(previewCacheQueue.queueId);
  if (!queue) throw new Error("The cache generation recorded no queue");
  leftover.queues.set(previewCacheQueue.queueId, {
    ...queue,
    tasks: [{ name: "pending" }],
  });
  leftover.services.clear();
  cases.push(["leftover cache generation", leftover]);
  for (const [name, sandbox] of cases) {
    const before = sandboxState(sandbox);
    await expect(seedPreview(seedRuntime(sandbox)), name).rejects.toThrow(
      seedRefusal
    );
    expect(commands(sandbox), name).toEqual([]);
    expect(sandboxState(sandbox), name).toEqual(before);
  }
});

test("a local seed fails closed when the cache state cannot be read", async () => {
  const cases: [string, (sandbox: Sandbox) => PreviewRuntime][] = [
    ...everyCacheRow.map(
      (id): [string, (sandbox: Sandbox) => PreviewRuntime] => [
        "Could not read the backend preview stack state",
        (sandbox) =>
          withStateResponse(
            seedRuntime(sandbox),
            id,
            () => new Response(null, { status: 403 })
          ),
      ]
    ),
    [
      "Invalid backend preview stack state",
      (sandbox) =>
        withStateResponse(
          seedRuntime(sandbox),
          previewCacheStackResources.actAs.worker,
          () => Response.json({ status: 7 })
        ),
    ],
  ];
  for (const [message, runtime] of cases) {
    const sandbox = seedSandbox(["api"]);
    const before = sandboxState(sandbox);
    await expect(seedPreview(runtime(sandbox))).rejects.toThrow(message);
    expect(commands(sandbox)).toEqual([]);
    expect(sandboxState(sandbox)).toEqual(before);
  }
});

test("a local seed keeps its existing guards before reading cache state", async () => {
  const cases: [string, Sandbox, Record<string, string>][] = [
    [
      "Preview seed runs only from a local operator shell",
      seedSandbox([]),
      { GITHUB_ACTIONS: "true" },
    ],
    [
      "Preview Google Cloud credentials are missing or target another project",
      seedSandbox([]),
      { GOOGLE_PROJECT_ID: "synthetic-other-project" },
    ],
    [
      "Preview services contain an active generation or are changing",
      sandboxOf(previousTarget()),
      {},
    ],
  ];
  const reconciling = seedSandbox(previewRoles);
  withService("api", (service) => ({ ...service, reconciling: true }))(
    reconciling
  );
  cases.push([
    "Preview services contain an active generation or are changing",
    reconciling,
    {},
  ]);
  for (const [message, sandbox, environment] of cases) {
    const before = sandboxState(sandbox);
    await expect(
      seedPreview(seedRuntime(sandbox, environment)),
      message
    ).rejects.toThrow(message);
    expect(commands(sandbox)).toEqual([]);
    expect(sandbox.calls.some((call) => call.includes(stateUrl))).toBe(false);
    expect(sandboxState(sandbox)).toEqual(before);
  }
});
