import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  observePreviewQueues,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueStateKey,
  previewQueueTopics,
} from "./queue-inventory.mjs";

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
  retryConfig: {
    maxAttempts: -1,
    minBackoff: "60s",
    maxBackoff: "900s",
    maxDoublings: 4,
    maxRetryDuration:
      topic === "workspace-reservation-hold-cleanup" ? "3600s" : "86400s",
  },
});

const queuePolicyFor = (desired, topic) => ({
  version: 1,
  etag: "BwX=",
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

const observe = (world, desired, extra = {}) =>
  observePreviewQueues({ desired, accessToken, request: world.request, now, ...extra });

const allUnknown = (reason) =>
  Object.fromEntries(previewQueueTopics.map((topic) => [topic, { state: "unknown", reason }]));

const presentFor = (desired, topic, pending = false) => ({
  state: "present",
  value: {
    name: desired.resources.queues[topic],
    environment_id: desired.environment_id,
    owned: true,
    target_safe: true,
    grants_safe: true,
    running: true,
    pending,
  },
});

const allPresent = (desired) =>
  Object.fromEntries(previewQueueTopics.map((topic) => [topic, presentFor(desired, topic)]));

const tasksCalls = (world) => world.calls.filter(({ url }) => url.includes("/tasks?"));

const cache = "workspace-cache-invalidation";
const automation = "workspace-email-automation-unit";
const holdCleanup = "workspace-reservation-hold-cleanup";

describe("previewQueueLogicalIds", () => {
  test("names one top-level row per canonical topic in the PR's own stage", () => {
    const desired = desiredFor(17);
    assert.deepEqual(previewQueueTopics, Object.keys(desired.resources.queues));
    assert.deepEqual(previewQueueLogicalIds, {
      "workspace-cache-invalidation": "PreviewEnvironmentQueueCacheInvalidation",
      "workspace-email-automation-unit": "PreviewEnvironmentQueueEmailAutomationUnit",
      "workspace-paid-fulfillment": "PreviewEnvironmentQueuePaidFulfillment",
      "workspace-late-payment-recovery": "PreviewEnvironmentQueueLatePaymentRecovery",
      "workspace-reservation-hold-cleanup": "PreviewEnvironmentQueueReservationHoldCleanup",
    });
    assert.equal(
      previewQueueStateKey(desired.environment_id, cache),
      `${stack}/${desired.environment_id}/PreviewEnvironmentQueueCacheInvalidation.json`
    );
    assert.deepEqual(Object.keys(previewQueueEnqueuers), previewQueueTopics);
  });
});

describe("observePreviewQueues", () => {
  test("reports each owned queue present and drained", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    const observed = await observe(world, desired);
    assert.deepEqual(Object.keys(observed), previewQueueTopics);
    assert.deepEqual(observed, allPresent(desired));
  });

  test("reports pending from one task or a further page only", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.tasks.set(queueName(desired, cache), {
      tasks: [{ name: `${queueName(desired, cache)}/tasks/order-secret-123` }],
    });
    world.tasks.set(queueName(desired, holdCleanup), { nextPageToken: "opaque" });
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], presentFor(desired, cache, true));
    assert.deepEqual(observed[holdCleanup], presentFor(desired, holdCleanup, true));
    assert.deepEqual(observed[automation], presentFor(desired, automation, false));
    assert.ok(!JSON.stringify(observed).includes("order-secret"));
  });

  test("sends only reads, refusing redirects, to the PR's exact resources", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    await observe(world, desired);
    const invoker = encodeURIComponent(desired.resources.service_accounts["tasks-invoker"]);
    const iamUrl = `https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/${invoker}:getIamPolicy?options.requestedPolicyVersion=3`;
    const listUrl = (key) =>
      `https://storage.googleapis.com/storage/v1/b/${bucket}/o?${new URLSearchParams({
        prefix: key,
        maxResults: "10",
        fields: "items(name,generation),nextPageToken",
      })}`;
    const lease = `${stack}/${desired.environment_id}/__lease__.json`;
    const expected = [listUrl(lease), listUrl(lease), iamUrl];
    for (const topic of previewQueueTopics) {
      const key = previewQueueStateKey(desired.environment_id, topic);
      const name = queueName(desired, topic);
      const generation = world.objects.get(key).generation;
      expected.push(
        listUrl(key),
        listUrl(key),
        `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media&generation=${generation}`,
        `https://cloudtasks.googleapis.com/v2/${name}`,
        `https://cloudtasks.googleapis.com/v2/${name}:getIamPolicy`,
        `https://cloudtasks.googleapis.com/v2/${name}/tasks?pageSize=1&responseView=BASIC&fields=tasks%28name%29%2CnextPageToken`
      );
    }
    assert.deepEqual(world.calls.map(({ url }) => url).sort(), expected.sort());
    // The invoker policy is read once for every topic.
    assert.equal(world.calls.filter(({ url }) => url === iamUrl).length, 1);
    for (const { url, options } of world.calls) {
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
      if (url.endsWith(":getIamPolicy") || url.includes(":getIamPolicy?")) {
        assert.equal(options.method, "POST");
        assert.equal(options.body, url === iamUrl ? undefined : '{"options":{"requestedPolicyVersion":3}}');
      } else {
        assert.equal(options.method, "GET");
        assert.equal(options.body, undefined);
      }
    }
  });

  test("reports absence only when the state listing and Cloud Tasks both affirm it", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    assert.deepEqual(
      await observe(world, desired),
      Object.fromEntries(previewQueueTopics.map((topic) => [topic, { state: "absent" }]))
    );
    assert.equal(tasksCalls(world).length, 0);

    const bare404 = async (input, options) =>
      String(input).startsWith("https://cloudtasks")
        ? new Response("not here", { status: 404 })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: bare404 }), allUnknown("queue-unreadable"));
    const proxy404 = async (input, options) =>
      String(input).startsWith("https://cloudtasks")
        ? Response.json({ error: { code: 404, status: "UNAVAILABLE" } }, { status: 404 })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: proxy404 }), allUnknown("queue-unreadable"));
  });

  test("never reads a missing or unreadable state bucket as absent rows", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    const otherBucket = {
      ...desired,
      resources: { ...desired.resources, state: { ...desired.resources.state, bucket: "x" } },
    };
    // A tampered bucket never reaches a request.
    assert.deepEqual(await observe(world, otherBucket), allUnknown("desired-invalid"));
    assert.equal(world.calls.length, 0);

    const missingBucket = async (input, options) =>
      String(input).startsWith("https://storage")
        ? Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 })
        : world.request(input, options);
    assert.deepEqual(
      await observe(world, desired, { request: missingBucket }),
      allUnknown("state-unreadable")
    );
    const forbidden = async (input, options) =>
      String(input).startsWith("https://storage")
        ? Response.json({ error: { code: 403 } }, { status: 403 })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: forbidden }), allUnknown("state-unreadable"));
    const paged = async (input, options) =>
      String(input).startsWith("https://storage")
        ? Response.json({ nextPageToken: "more" })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: paged }), allUnknown("state-unreadable"));
  });

  test("never adopts a queue the PR's state does not record", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.objects.delete(previewQueueStateKey(desired.environment_id, cache));
    world.tasks.set(queueName(desired, cache), { tasks: [{}] });
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-unowned" });
    assert.deepEqual(observed[automation], presentFor(desired, automation));
    assert.ok(!tasksCalls(world).some(({ url }) => url.includes(queueName(desired, cache))));
  });

  test("reports a recorded queue that no longer exists as stale state", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.queues.delete(queueName(desired, cache));
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], { state: "unknown", reason: "state-stale" });
  });

  describe("refuses a state row that is not this topic's settled queue", () => {
    const cases = [
      ...["creating", "updating", "deleting", "replacing", "replaced"].map((status) => [
        `status ${status}`,
        (row) => ({ ...row, status }),
        "state-interrupted",
      ]),
      ["an unknown status", (row) => ({ ...row, status: "gone" }), "state-malformed"],
      ["an array", () => [], "state-malformed"],
      ["an action row", (row) => ({ ...row, kind: "action" }), "state-malformed"],
      ["an adopting row", (row) => ({ ...row, adopting: true }), "state-adopted"],
      ["a blocked adoption", (row) => ({ ...row, adoptionBlocked: "migrated-fqn" }), "state-adopted"],
      ["another resource type", (row) => ({ ...row, resourceType: "GCP.PubSub.Topic" }), "state-foreign"],
      ["another logical ID", (row) => ({ ...row, logicalId: "Other", fqn: "Other" }), "state-foreign"],
      ["a namespaced FQN", (row) => ({ ...row, fqn: `Ns/${row.logicalId}`, namespace: { Id: "Ns" } }), "state-foreign"],
      ["a retained queue", (row) => ({ ...row, removalPolicy: "retain" }), "state-foreign"],
      ["a local emulation", (row) => ({ ...row, providerMode: "local" }), "state-foreign"],
      ["no attributes", (row) => ({ ...row, attr: undefined }), "state-foreign"],
      [
        "another queue path",
        (row) => ({ ...row, attr: { ...row.attr, name: `${row.attr.name}-x` } }),
        "state-foreign",
      ],
      [
        "another project",
        (row) => ({ ...row, attr: { ...row.attr, project: "deskohub-workspace-production" } }),
        "state-foreign",
      ],
      [
        "another queue ID prop",
        (row) => ({ ...row, props: { ...row.props, queueId: "workspace-cache-invalidation" } }),
        "state-foreign",
      ],
    ];
    for (const [name, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        const key = previewQueueStateKey(desired.environment_id, cache);
        world.putObject(key, change(world.objects.get(key).body));
        world.tasks.set(queueName(desired, cache), { tasks: [{}] });
        const observed = await observe(world, desired);
        assert.deepEqual(observed[cache], { state: "unknown", reason });
        assert.deepEqual(observed[automation], presentFor(desired, automation));
        assert.equal(tasksCalls(world).filter(({ url }) => url.includes(queueName(desired, cache))).length, 0);
      });
    }
  });

  describe("fails closed on queue drift", () => {
    const cases = [
      ["a paused queue", cache, (queue) => ({ ...queue, state: "PAUSED" }), "queue-not-running"],
      ["a missing state", cache, (queue) => ({ ...queue, state: undefined }), "queue-not-running"],
      [
        "a queue-level HTTP target",
        cache,
        (queue) => ({ ...queue, httpTarget: { uriOverride: { host: "evil.example" } } }),
        "queue-target-override",
      ],
      [
        "an App Engine override",
        cache,
        (queue) => ({ ...queue, appEngineRoutingOverride: { service: "x" } }),
        "queue-target-override",
      ],
      ["another name", cache, (queue) => ({ ...queue, name: `${parent}/queues/other` }), "queue-conflicting"],
      [
        "a longer hold cleanup retry",
        holdCleanup,
        (queue) => ({ ...queue, retryConfig: { ...queue.retryConfig, maxRetryDuration: "7200s" } }),
        "queue-retry-drift",
      ],
      [
        "a hold cleanup without retry settings",
        holdCleanup,
        (queue) => ({ ...queue, retryConfig: undefined }),
        "queue-retry-drift",
      ],
    ];
    for (const [name, topic, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        world.queues.set(queueName(desired, topic), change(world.queues.get(queueName(desired, topic))));
        const observed = await observe(world, desired);
        assert.deepEqual(observed[topic], { state: "unknown", reason });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(queueName(desired, topic))));
      });
    }
  });

  describe("requires exactly the pilot's enqueuer grants on each queue", () => {
    const other = desiredFor(18);
    const cases = [
      [
        "a public member",
        cache,
        (policy) => ({ bindings: [...policy.bindings, { role: "roles/cloudtasks.viewer", members: ["allUsers"] }] }),
        "queue-public",
      ],
      [
        "another PR's enqueuer",
        cache,
        (policy) => ({
          bindings: [
            { role: "roles/cloudtasks.enqueuer", members: [...policy.bindings[0].members, member(other, "worker")] },
          ],
        }),
        "queue-grants-foreign",
      ],
      [
        "a worker enqueuer on the API-only hold cleanup",
        holdCleanup,
        (policy, desired) => ({
          bindings: [
            { role: "roles/cloudtasks.enqueuer", members: [member(desired, "api"), member(desired, "worker")] },
          ],
        }),
        "queue-grants-foreign",
      ],
      [
        "an API enqueuer on worker-only automation",
        automation,
        (policy, desired) => ({
          bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(desired, "api"), member(desired, "worker")] }],
        }),
        "queue-grants-foreign",
      ],
      [
        "a missing worker enqueuer",
        cache,
        (policy, desired) => ({
          bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(desired, "api")] }],
        }),
        "queue-grants-missing",
      ],
      ["no bindings", cache, () => ({}), "queue-grants-missing"],
      [
        "a conditional grant",
        cache,
        (policy) => ({ bindings: [{ ...policy.bindings[0], condition: { expression: "true" } }] }),
        "queue-grants-foreign",
      ],
      [
        "another role",
        cache,
        (policy) => ({
          bindings: [...policy.bindings, { role: "roles/cloudtasks.taskRunner", members: [tasksAgent] }],
        }),
        "queue-grants-foreign",
      ],
      ["malformed bindings", cache, () => ({ bindings: "all" }), "queue-unreadable"],
    ];
    for (const [name, topic, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        const key = queueName(desired, topic);
        world.queuePolicies.set(key, change(world.queuePolicies.get(key), desired));
        const observed = await observe(world, desired);
        assert.deepEqual(observed[topic], { state: "unknown", reason });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(key)));
      });
    }

    test("an unreadable queue policy", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      world.queuePolicies.delete(queueName(desired, cache));
      const observed = await observe(world, desired);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-iam-unreadable" });
    });
  });

  describe("requires the pilot's act-as grants on the tasks invoker", () => {
    test("a missing worker act-as blocks only the worker's topics", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      const invoker = desired.resources.service_accounts["tasks-invoker"];
      world.invokerPolicies.set(invoker, {
        bindings: [
          { role: "roles/iam.serviceAccountUser", members: [member(desired, "api")] },
          { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent] },
        ],
      });
      const observed = await observe(world, desired);
      assert.deepEqual(observed[holdCleanup], presentFor(desired, holdCleanup));
      for (const topic of previewQueueTopics.filter((topic) => topic !== holdCleanup)) {
        assert.deepEqual(observed[topic], { state: "unknown", reason: "invoker-grants-missing" });
      }
    });

    const cases = [
      [
        "another PR's runtime may act as it",
        (desired) => ({
          bindings: [
            { role: "roles/iam.serviceAccountUser", members: [member(desired, "api"), member(desired, "worker"), member(desiredFor(18), "api")] },
            { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent] },
          ],
        }),
        "invoker-grants-foreign",
      ],
      [
        "a public member",
        (desired) => ({
          bindings: [...invokerPolicyFor(desired).bindings, { role: "roles/iam.serviceAccountUser", members: ["allAuthenticatedUsers"] }],
        }),
        "invoker-public",
      ],
      [
        "no token creator for Cloud Tasks",
        (desired) => ({ bindings: [invokerPolicyFor(desired).bindings[0]] }),
        "invoker-grants-missing",
      ],
      [
        "another token creator",
        (desired) => ({
          bindings: [
            invokerPolicyFor(desired).bindings[0],
            { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent, member(desired, "api")] },
          ],
        }),
        "invoker-grants-foreign",
      ],
      [
        "an owner grant",
        (desired) => ({
          bindings: [...invokerPolicyFor(desired).bindings, { role: "roles/owner", members: ["user:someone@example.com"] }],
        }),
        "invoker-grants-foreign",
      ],
    ];
    for (const [name, policy, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        world.invokerPolicies.set(desired.resources.service_accounts["tasks-invoker"], policy(desired));
        assert.deepEqual(await observe(world, desired), allUnknown(reason));
        assert.equal(tasksCalls(world).length, 0);
      });
    }

    test("a missing invoker", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      world.invokerPolicies.clear();
      assert.deepEqual(await observe(world, desired), allUnknown("invoker-unreadable"));
    });
  });

  describe("respects the stage's deploy lease", () => {
    const leaseKey = (desired) => `${stack}/${desired.environment_id}/__lease__.json`;
    const cases = [
      ["a live lease", { token: "t", expiresAt: now() + 1 }, "state-busy"],
      ["a migrated stage", { token: "migrated:dynamodb", expiresAt: 0 }, "state-unreadable"],
      ["a malformed lease", { token: 1 }, "state-malformed"],
    ];
    for (const [name, lease, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        world.putObject(leaseKey(desired), lease);
        assert.deepEqual(await observe(world, desired), allUnknown(reason));
        assert.ok(world.calls.every(({ url }) => url.startsWith("https://storage.googleapis.com/")));
      });
    }

    test("a lease disappears between listing and reading", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      const key = leaseKey(desired);
      world.putObject(key, { token: "t", expiresAt: now() + 1 });
      world.hooks.push((url) => {
        if (url.searchParams.get("prefix") === key) world.objects.delete(key);
      });
      assert.deepEqual(await observe(world, desired), allUnknown("state-changing"));
      assert.equal(tasksCalls(world).length, 0);
    });

    test("a deploy starts while the inventory is reading tasks", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      world.hooks.push((url) => {
        if (url.pathname.endsWith("/tasks")) {
          world.putObject(leaseKey(desired), { token: "t", expiresAt: now() + 1 });
        }
      });
      assert.deepEqual(await observe(world, desired), allUnknown("state-busy"));
    });

    test("an expired lease", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      world.putObject(leaseKey(desired), { token: "t", expiresAt: now() - 1 });
      assert.deepEqual(await observe(world, desired), allPresent(desired));
    });
  });

  test("a state row appears while the queue is still missing", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    const key = previewQueueStateKey(desired.environment_id, cache);
    world.hooks.push((url) => {
      if (url.pathname.endsWith(queueName(desired, cache))) {
        world.putObject(key, { status: "creating" });
      }
    });
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], { state: "unknown", reason: "state-changing" });
  });

  test("reports state that moves during the read as changing", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    const key = previewQueueStateKey(desired.environment_id, cache);
    world.hooks.push((url) => {
      if (url.pathname.endsWith(`${queueName(desired, cache)}/tasks`)) {
        world.putObject(key, world.objects.get(key).body);
      }
    });
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], { state: "unknown", reason: "state-changing" });
    assert.deepEqual(observed[automation], presentFor(desired, automation));
  });

  test("reports a row replaced between listing and read as changing", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    const key = previewQueueStateKey(desired.environment_id, cache);
    let listed = false;
    world.hooks.push((url) => {
      if (!listed && url.searchParams.get("prefix") === key) {
        listed = true;
        world.putObject(key, world.objects.get(key).body);
      }
    });
    const observed = await observe(world, desired);
    assert.deepEqual(observed[cache], { state: "unknown", reason: "state-changing" });
  });

  test("the planner waits for a pending page before replacing missing services", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    const requested = {
      repository_id: repositoryId, pr_number: 17, head_sha: sha("a"), head_ref: "feat/pr-17",
    };
    const plan = () => planPreviewEnvironment({
      requested,
      live: { ok: true, request: requested },
      inventory: {
        observe: async (target) => ({
          frontend: { state: "present", value: {
            deployment_id: "dpl_pr17", git_ref: requested.head_ref, commit_sha: requested.head_sha, ready: true,
          } },
          database: { state: "present", value: {
            branch_id: "br-pr-17", branch_name: target.branch.neon_branch_name, integration_owned: true,
          } },
          builds: { state: "present", value: { generation: "123", in_flight: [] } },
          image: { state: "absent" },
          services: Object.fromEntries(Object.keys(target.resources.services).map((role) => [role, { state: "absent" }])),
          queues: await observe(world, target),
        }),
      },
    });
    world.tasks.set(queueName(desired, cache), { nextPageToken: "more" });
    const waiting = await plan();
    assert.equal(waiting.action, "wait");
    assert.equal(waiting.reason, "queue-draining");
    world.tasks.clear();
    const drained = await plan();
    assert.equal(drained.action, "provision");
    assert.equal(drained.requires_approval, true);
  });

  describe("keeps concurrent PRs apart", () => {
    test("each PR reads and sees only its own queues", async () => {
      const world = sandbox();
      const first = desiredFor(17);
      const second = desiredFor(18);
      world.deploy(first);
      world.deploy(second);
      world.tasks.set(queueName(second, cache), { tasks: [{}] });
      assert.deepEqual(await observe(world, first), allPresent(first));
      const own = new Set([first.environment_id]);
      for (const { url } of world.calls) {
        assert.ok(!url.includes(second.environment_id), url);
        assert.ok([...own].some((id) => url.includes(id)) || url.includes("lease"), url);
      }
      const observedSecond = await observe(world, second);
      assert.deepEqual(observedSecond[cache], presentFor(second, cache, true));
    });

    test("another PR's row written under this PR's key is foreign", async () => {
      const world = sandbox();
      const first = desiredFor(17);
      const second = desiredFor(18);
      world.deploy(first);
      world.deploy(second);
      world.putObject(previewQueueStateKey(first.environment_id, cache), rowFor(second, cache));
      const observed = await observe(world, first);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "state-foreign" });
      assert.ok(!world.calls.some(({ url }) => url.includes(second.environment_id)));
    });

    test("a shared default queue is never read", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.queues.set(`${parent}/queues/workspace-cache-invalidation`, { name: "shared", state: "RUNNING" });
      await observe(world, desired);
      assert.ok(!world.calls.some(({ url }) => /queues\/workspace-/.test(url)));
    });
  });

  test("refuses a desired environment that is not canonical", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    const tampered = [
      { ...desired, resources: { ...desired.resources, queues: { ...desired.resources.queues, [cache]: "workspace-cache-invalidation" } } },
      { ...desired, environment_id: "wp-000000-1" },
      { ...desired, resources: { ...desired.resources, project: "deskohub-workspace-production" } },
      null,
      "desired",
    ];
    for (const value of tampered) {
      assert.deepEqual(await observe(world, value), allUnknown("desired-invalid"));
    }
    assert.equal(world.calls.length, 0);
  });

  test("refuses a missing or malformed token without a request", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    for (const token of [undefined, "", "bad token", 42, "x".repeat(4097)]) {
      assert.deepEqual(
        await observePreviewQueues({ desired, accessToken: token, request: world.request, now }),
        allUnknown("credentials-invalid")
      );
    }
    assert.deepEqual(
      await observePreviewQueues({ desired, accessToken, request: "fetch", now }),
      allUnknown("request-invalid")
    );
    assert.equal(world.calls.length, 0);
  });

  test("cancels oversized state responses without buffering the rest", async () => {
    let chunks = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode("é".repeat(128 * 1024));
    const request = async () => new Response(new ReadableStream({
      pull(controller) {
        if (chunks === 16) return controller.close();
        chunks += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 }));
    const result = await observePreviewQueues({ desired: desiredFor(17), accessToken, request, now });
    assert.deepEqual(result, allUnknown("state-unreadable"));
    assert.equal(cancelled, true);
    assert.equal(chunks, 5);
  });

  test("fails closed on redirects, transport errors and malformed bodies", async () => {
    const desired = desiredFor(17);
    const secret = `postgres://user:${accessToken}@ep-x.neon.tech/db`;
    const variants = [
      async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      async () => {
        throw new Error(secret);
      },
      async () => new Response(`<html>${secret}</html>`, { status: 200 }),
      async () => Response.json({ error: { message: secret } }, { status: 500 }),
      async () => new Response("{}", { status: 200, headers: { "content-length": String(2 ** 30) } }),
      async () => {
        const response = Response.json({ items: [] });
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      },
    ];
    for (const request of variants) {
      const observed = await observePreviewQueues({ desired, accessToken, request, now });
      assert.deepEqual(observed, allUnknown("state-unreadable"));
      assert.ok(!JSON.stringify(observed).includes(accessToken));
    }

    const world = sandbox();
    world.deploy(desired);
    const brokenTasks = async (input, options) =>
      String(input).includes("/tasks?")
        ? Response.json({ tasks: "many" })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: brokenTasks }), allUnknown("tasks-unreadable"));
    const redirectQueue = async (input, options) =>
      /^https:\/\/cloudtasks\.googleapis\.com\/v2\/[^:?]+\/queues\/[^/:?]+$/.test(String(input))
        ? new Response(null, { status: 307, headers: { location: "https://evil.example/" } })
        : world.request(input, options);
    assert.deepEqual(await observe(world, desired, { request: redirectQueue }), allUnknown("queue-unreadable"));
  });

  test("never carries paths, provider messages, task names or the token", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.queues.delete(queueName(desired, cache));
    world.objects.delete(previewQueueStateKey(desired.environment_id, automation));
    world.tasks.set(queueName(desired, holdCleanup), {
      tasks: [{ name: "projects/x/tasks/order-9-hold-2026", httpRequest: { body: "c2VjcmV0" } }],
    });
    const text = JSON.stringify(await observe(world, desired));
    for (const leak of ["https://", "projects/", accessToken, "NOT_FOUND", "order-9", "c2VjcmV0", bucket]) {
      assert.ok(!text.includes(leak), leak);
    }
  });
});
