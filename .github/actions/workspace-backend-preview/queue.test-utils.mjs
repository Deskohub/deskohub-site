import { desiredPreviewEnvironment, previewQueueRetryConfigs, previewQueueEnqueuers, previewQueueLogicalIds, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewQueueStateKey } from "./queue-inventory.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const parent = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const tasksAgent =
  "serviceAccount:service-759037106024@gcp-sa-cloudtasks.iam.gserviceaccount.com";
const sha = (char) => char.repeat(40);
const now = () => 1_000_000;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: sha("a"),
    head_ref: `feat/pr-${pr}`,
  });

const queueName = (desired, topic) => `${parent}/queues/${desired.resources.queues[topic]}`;
const member = (desired, account) =>
  `serviceAccount:${desired.resources.service_accounts[account]}`;

/** The Alchemy row the per-PR stack writes for one queue. */
const rowFor = (desired, topic) => ({
  kind: "resource",
  resourceType: "GCP.CloudTasks.Queue",
  namespace: undefined,
  fqn: previewQueueLogicalIds[topic],
  logicalId: previewQueueLogicalIds[topic],
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "created",
  downstream: [],
  bindings: [],
  props: {
    queueId: desired.resources.queues[topic],
    location: "europe-west1",
  },
  attr: {
    name: queueName(desired, topic),
    queueId: desired.resources.queues[topic],
    project: "deskohub-workspace-sandbox",
    location: "europe-west1",
    state: "RUNNING",
    httpTarget: undefined,
  },
});

const queueFor = (desired, topic) => ({
  name: queueName(desired, topic),
  state: "RUNNING",
  rateLimits: { maxDispatchesPerSecond: 1, maxConcurrentDispatches: 1 },
  retryConfig: { ...previewQueueRetryConfigs[topic] },
});

const queuePolicyFor = (desired, topic) => ({
  version: 1,
  etag: "BwU=",
  bindings: [
    {
      role: "roles/cloudtasks.enqueuer",
      members: previewQueueEnqueuers[topic].map((account) => member(desired, account)),
    },
  ],
});

const invokerPolicyFor = (desired) => ({
  version: 1,
  bindings: [
    {
      role: "roles/iam.serviceAccountUser",
      members: [member(desired, "api"), member(desired, "worker")],
    },
    { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent] },
  ],
});

/** Sandbox state, queues and policies by exact name, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const queues = new Map();
  const queuePolicies = new Map();
  const invokerPolicies = new Map();
  const tasks = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired, topics = previewQueueTopics) => {
    for (const topic of topics) {
      putObject(previewQueueStateKey(desired.environment_id, topic), rowFor(desired, topic));
      queues.set(queueName(desired, topic), queueFor(desired, topic));
      queuePolicies.set(queueName(desired, topic), queuePolicyFor(desired, topic));
    }
    invokerPolicies.set(
      desired.resources.service_accounts["tasks-invoker"],
      invokerPolicyFor(desired)
    );
  };
  const notFound = () =>
    Response.json(
      { error: { code: 404, status: "NOT_FOUND", message: `missing for ${accessToken}` } },
      { status: 404 }
    );
  const handle = (url, options) => {
    if (url.origin === "https://storage.googleapis.com") {
      const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
      if (options.method !== "GET") return Response.json({}, { status: 405 });
      if ((listing ?? media)?.[1] !== bucket) {
        return Response.json(
          { error: { code: 404, message: "The specified bucket does not exist." } },
          { status: 404 }
        );
      }
      if (listing) {
        const prefix = url.searchParams.get("prefix");
        const items = [...objects]
          .filter(([key]) => key.startsWith(prefix))
          .map(([name, { generation }]) => ({ name, generation }));
        if (url.searchParams.get("fields") === "items(name),nextPageToken") {
          const page = items.slice(0, Number(url.searchParams.get("maxResults"))).map(({ name }) => ({ name }));
          return Response.json({
            items: page,
            ...(page.length < items.length ? { nextPageToken: "more" } : {}),
          });
        }
        return Response.json(items.length ? { items } : {});
      }
      const key = decodeURIComponent(media[2]);
      const object = objects.get(key);
      if (
        url.searchParams.get("alt") !== "media" ||
        !object ||
        object.generation !== url.searchParams.get("generation")
      ) {
        return Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
      }
      return Response.json(structuredClone(object.body));
    }
    if (url.origin === "https://cloudtasks.googleapis.com") {
      const path = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
      if (path.endsWith(":getIamPolicy")) {
        const name = path.slice(0, -":getIamPolicy".length);
        if (options.method !== "POST" || url.search !== "") {
          return Response.json({}, { status: 400 });
        }
        return queuePolicies.has(name)
          ? Response.json(structuredClone(queuePolicies.get(name)))
          : notFound();
      }
      if (options.method !== "GET") return Response.json({}, { status: 405 });
      if (path.endsWith("/tasks")) {
        const name = path.slice(0, -"/tasks".length);
        if (!queues.has(name)) return notFound();
        return Response.json(structuredClone(tasks.get(name) ?? {}));
      }
      if (url.search !== "") return Response.json({}, { status: 400 });
      return queues.has(path) ? Response.json(structuredClone(queues.get(path))) : notFound();
    }
    if (url.origin === "https://iam.googleapis.com") {
      const match =
        /^\/v1\/projects\/deskohub-workspace-sandbox\/serviceAccounts\/([^/]+):getIamPolicy$/.exec(
          url.pathname
        );
      if (!match || options.method !== "POST") return Response.json({}, { status: 400 });
      const email = decodeURIComponent(match[1]);
      return invokerPolicies.has(email)
        ? Response.json(structuredClone(invokerPolicies.get(email)))
        : notFound();
    }
    return Response.json({}, { status: 400 });
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    const url = new URL(input);
    const response = handle(url, options);
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return {
    objects,
    queues,
    queuePolicies,
    invokerPolicies,
    tasks,
    calls,
    hooks,
    putObject,
    deploy,
    request,
  };
};

export {
  accessToken,
  bucket,
  desiredFor,
  invokerPolicyFor,
  member,
  now,
  parent,
  queueName,
  repositoryId,
  rowFor,
  sandbox,
  sha,
  stack,
  tasksAgent,
};
