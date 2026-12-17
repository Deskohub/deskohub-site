import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewQueueEnqueuers, previewQueueLogicalIds, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import {
  observeDrainQueues,
  observeQueuesAfterInterruptedDelete,
  observePreviewQueues,
  observeQueueGrantTargets,
  previewQueueStateKey,
} from "./queue-inventory.mjs";

import {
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
} from "./queue.test-utils.mjs";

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

  test("grants hold-cleanup enqueue to the API alone", async () => {
    assert.deepEqual(previewQueueEnqueuers[holdCleanup], ["api"]);
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    assert.deepEqual(world.queuePolicies.get(queueName(desired, holdCleanup)).bindings, [
      { role: "roles/cloudtasks.enqueuer", members: [member(desired, "api")] },
    ]);
    assert.deepEqual(await observe(world, desired), allPresent(desired));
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
      ...[
        [cache, "maxAttempts", -1],
        [automation, "maxRetryDuration", "86400s"],
        ["workspace-paid-fulfillment", "minBackoff", "30s"],
        ["workspace-late-payment-recovery", "maxBackoff", "600s"],
        [holdCleanup, "maxDoublings", 3],
      ].map(([topic, field, value]) => [
        `changed ${field} on ${topic}`, topic,
        (queue) => ({ ...queue, retryConfig: { ...queue.retryConfig, [field]: value } }),
        "queue-retry-drift",
      ]),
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
        for (const read of [observePreviewQueues, observeDrainQueues, observeQueueGrantTargets]) {
          const observed = await read({ desired, accessToken, request: world.request, now });
          assert.deepEqual(observed[topic], { state: "unknown", reason });
        }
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
        "a worker enqueuer on API-only hold cleanup",
        holdCleanup,
        (policy, desired) => ({
          bindings: [
            { role: "roles/cloudtasks.enqueuer", members: [member(desired, "api"), member(desired, "worker")] },
          ],
        }),
        "queue-grants-foreign",
      ],
      [
        "only a worker enqueuer on API-only hold cleanup",
        holdCleanup,
        (policy, desired) => ({
          bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(desired, "worker")] }],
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

  describe("requires each topic’s producers to have act-as grants on the preview tasks invoker", () => {
    test("a missing worker act-as blocks every topic the worker enqueues", async () => {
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
      const workerTopics = previewQueueTopics.filter((topic) => topic !== holdCleanup);
      for (const topic of workerTopics) {
        assert.ok(previewQueueEnqueuers[topic].includes("worker"), topic);
        assert.deepEqual(observed[topic], { state: "unknown", reason: "invoker-grants-missing" });
      }
      // Only the API enqueues hold cleanup, so its own act-as suffices there.
      assert.deepEqual(observed[holdCleanup], presentFor(desired, holdCleanup));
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

describe("observeDrainQueues", () => {
  const drain = (world, desired, extra = {}) =>
    observeDrainQueues({ desired, accessToken, request: world.request, now, ...extra });
  const drainFor = (pending, enqueuers) => ({ state: "present", value: { pending, enqueuers } });
  const revoke = (world, desired, topic, policy = { version: 1, etag: "BwY=" }) =>
    world.queuePolicies.set(queueName(desired, topic), policy);
  const revokeAll = (world, desired) => {
    for (const topic of previewQueueTopics) revoke(world, desired, topic);
  };

  test("reports only pending and enqueuers for queues still granted", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.tasks.set(queueName(desired, cache), { tasks: [{ name: "x/tasks/order-secret-1" }] });
    const observed = await drain(world, desired);
    assert.deepEqual(Object.keys(observed), previewQueueTopics);
    for (const topic of previewQueueTopics) {
      assert.deepEqual(observed[topic], drainFor(topic === cache, "present"));
      assert.deepEqual(Object.keys(observed[topic].value).sort(), ["enqueuers", "pending"]);
    }
    assert.ok(!JSON.stringify(observed).includes("order-secret"));
  });

  test("keeps reporting pending after the enqueuer grants are removed", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    world.tasks.set(queueName(desired, cache), { tasks: [{}] });
    world.tasks.set(queueName(desired, holdCleanup), { nextPageToken: "opaque" });
    revoke(world, desired, cache);
    revoke(world, desired, holdCleanup, { etag: "BwY=", bindings: [] });
    revoke(world, desired, automation, { etag: "BwY=" });
    const observed = await drain(world, desired);
    assert.deepEqual(observed[cache], drainFor(true, "absent"));
    assert.deepEqual(observed[holdCleanup], drainFor(true, "absent"));
    assert.deepEqual(observed[automation], drainFor(false, "absent"));
    assert.deepEqual(observed["workspace-paid-fulfillment"], drainFor(false, "present"));
    world.tasks.clear();
    revokeAll(world, desired);
    const drained = await drain(world, desired);
    for (const topic of previewQueueTopics) assert.deepEqual(drained[topic], drainFor(false, "absent"));
  });

  test("reports absence exactly as the normal inventory does", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired, previewQueueTopics.filter((topic) => topic !== cache));
    const observed = await drain(world, desired);
    assert.deepEqual(observed[cache], { state: "absent" });
    assert.deepEqual(observed[automation], drainFor(false, "present"));
  });

  describe("refuses a queue policy that is neither the normal grants nor explicitly empty", () => {
    const other = desiredFor(18);
    const enqueuer = (members) => ({ role: "roles/cloudtasks.enqueuer", members });
    const cases = [
      ["a null policy", cache, () => null, "queue-iam-unreadable"],
      ["null bindings", cache, () => ({ etag: "BwY=", bindings: null }), "queue-unreadable"],
      ["malformed bindings", cache, () => ({ etag: "BwY=", bindings: "none" }), "queue-unreadable"],
      ["an empty policy without an etag", cache, () => ({ bindings: [] }), "queue-unreadable"],
      ["an empty policy with an empty etag", cache, () => ({ etag: "" }), "queue-unreadable"],
      ["an empty policy with a non-string etag", cache, () => ({ etag: 7 }), "queue-unreadable"],
      ["a bare empty object", cache, () => ({}), "queue-unreadable"],
      ["an empty policy with an unexpected field", cache, () => ({ etag: "BwY=", auditConfigs: [] }), "queue-unreadable"],
      ["an empty policy with an unknown version", cache, () => ({ etag: "BwY=", version: 2 }), "queue-unreadable"],
      [
        "a grant policy with an unexpected field",
        cache,
        (policy) => ({ ...policy, auditConfigs: [] }),
        "queue-unreadable",
      ],
      [
        "a binding with an unexpected field",
        cache,
        (policy) => ({ ...policy, bindings: [{ ...policy.bindings[0], note: "x" }] }),
        "queue-unreadable",
      ],
      [
        "an empty member set",
        cache,
        (policy) => ({ ...policy, bindings: [enqueuer([])] }),
        "queue-unreadable",
      ],
      [
        "an empty member set beside the normal grants",
        cache,
        (policy) => ({ ...policy, bindings: [...policy.bindings, enqueuer([])] }),
        "queue-unreadable",
      ],
      [
        "a partial removal",
        cache,
        (policy, desired) => ({ ...policy, bindings: [enqueuer([member(desired, "api")])] }),
        "queue-grants-missing",
      ],
      [
        "a conditional grant",
        cache,
        (policy) => ({ ...policy, bindings: [{ ...policy.bindings[0], condition: { expression: "true" } }] }),
        "queue-grants-foreign",
      ],
      [
        "another PR's enqueuer",
        cache,
        (policy) => ({
          ...policy,
          bindings: [enqueuer([...policy.bindings[0].members, member(other, "worker")])],
        }),
        "queue-grants-foreign",
      ],
      [
        "only another PR's enqueuer",
        cache,
        (policy) => ({ ...policy, bindings: [enqueuer([member(other, "worker")])] }),
        "queue-grants-foreign",
      ],
      [
        "another role",
        cache,
        (policy) => ({ ...policy, bindings: [{ role: "roles/cloudtasks.taskRunner", members: [tasksAgent] }] }),
        "queue-grants-foreign",
      ],
      [
        "a public member",
        cache,
        (policy) => ({ ...policy, bindings: [enqueuer(["allUsers"])] }),
        "queue-public",
      ],
      [
        "a worker enqueuer on API-only hold cleanup",
        holdCleanup,
        (policy, desired) => ({
          ...policy,
          bindings: [enqueuer([member(desired, "api"), member(desired, "worker")])],
        }),
        "queue-grants-foreign",
      ],
    ];
    for (const [name, topic, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        world.tasks.set(queueName(desired, topic), { tasks: [{}] });
        const key = queueName(desired, topic);
        world.queuePolicies.set(key, change(world.queuePolicies.get(key), desired));
        const observed = await drain(world, desired);
        assert.deepEqual(observed[topic], { state: "unknown", reason });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(key)));
      });
    }

    test("an unreadable queue policy", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      world.queuePolicies.delete(queueName(desired, cache));
      const observed = await drain(world, desired);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-iam-unreadable" });
      assert.ok(!tasksCalls(world).some(({ url }) => url.includes(queueName(desired, cache))));
    });
  });

  describe("keeps every other check of the normal inventory", () => {
    const cases = [
      [
        "the tasks invoker lost the worker act-as",
        automation,
        (world, desired) =>
          world.invokerPolicies.set(desired.resources.service_accounts["tasks-invoker"], {
            bindings: [
              { role: "roles/iam.serviceAccountUser", members: [member(desired, "api")] },
              { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent] },
            ],
          }),
        "invoker-grants-missing",
      ],
      [
        "the tasks invoker has no bindings",
        automation,
        (world, desired) =>
          world.invokerPolicies.set(desired.resources.service_accounts["tasks-invoker"], { etag: "BwY=" }),
        "invoker-grants-missing",
      ],
      [
        "a queue-level target",
        cache,
        (world, desired) =>
          world.queues.set(queueName(desired, cache), {
            ...world.queues.get(queueName(desired, cache)),
            httpTarget: { uri: "https://evil.example/" },
          }),
        "queue-target-override",
      ],
      [
        "a paused queue",
        cache,
        (world, desired) =>
          world.queues.set(queueName(desired, cache), {
            ...world.queues.get(queueName(desired, cache)),
            state: "PAUSED",
          }),
        "queue-not-running",
      ],
      [
        "an adopted row",
        cache,
        (world, desired) =>
          world.putObject(previewQueueStateKey(desired.environment_id, cache), {
            ...rowFor(desired, cache),
            adopting: true,
          }),
        "state-adopted",
      ],
      [
        "an unrecorded queue",
        cache,
        (world, desired) => world.objects.delete(previewQueueStateKey(desired.environment_id, cache)),
        "queue-unowned",
      ],
      [
        "another PR's row under this PR's key",
        cache,
        (world, desired) =>
          world.putObject(previewQueueStateKey(desired.environment_id, cache), rowFor(desiredFor(18), cache)),
        "state-foreign",
      ],
    ];
    for (const [name, topic, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deploy(desired);
        revokeAll(world, desired);
        world.tasks.set(queueName(desired, topic), { tasks: [{}] });
        change(world, desired);
        const observed = await drain(world, desired);
        assert.deepEqual(observed[topic], { state: "unknown", reason });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(queueName(desired, topic))));
      });
    }

    test("a live deploy lease keeps every topic unknown", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      revokeAll(world, desired);
      world.putObject(`${stack}/${desired.environment_id}/__lease__.json`, {
        token: "deploy",
        expiresAt: now() + 1,
      });
      assert.deepEqual(await drain(world, desired), allUnknown("state-busy"));
    });

    test("state that moves while tasks are read", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      revokeAll(world, desired);
      const key = previewQueueStateKey(desired.environment_id, cache);
      world.hooks.push((url) => {
        if (url.pathname.endsWith(`${desired.resources.queues[cache]}/tasks`)) {
          world.putObject(key, rowFor(desired, cache));
        }
      });
      const observed = await drain(world, desired);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "state-changing" });
    });

    test("malformed task pages and redirects", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      revokeAll(world, desired);
      const brokenTasks = async (input, options) =>
        String(input).includes("/tasks?") ? Response.json({ tasks: "many" }) : world.request(input, options);
      assert.deepEqual(await drain(world, desired, { request: brokenTasks }), allUnknown("tasks-unreadable"));
      const redirectPolicy = async (input, options) =>
        /\/queues\/[^/:?]+:getIamPolicy$/.test(String(input))
          ? new Response(null, { status: 307, headers: { location: "https://evil.example/" } })
          : world.request(input, options);
      assert.deepEqual(
        await drain(world, desired, { request: redirectPolicy }),
        allUnknown("queue-iam-unreadable")
      );
    });

    test("a desired environment that is not canonical or a malformed token", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deploy(desired);
      const tampered = {
        ...desired,
        resources: { ...desired.resources, queues: { ...desired.resources.queues, [cache]: "workspace-cache-invalidation" } },
      };
      assert.deepEqual(await drain(world, tampered), allUnknown("desired-invalid"));
      assert.deepEqual(await drain(world, desired, { accessToken: "bad token" }), allUnknown("credentials-invalid"));
      assert.equal(world.calls.length, 0);
    });
  });

  test("requires an injected request and never falls back to fetch", async () => {
    const desired = desiredFor(17);
    const original = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return Response.json({}, { status: 500 });
    };
    try {
      assert.deepEqual(await observeDrainQueues(null), allUnknown("desired-invalid"));
      assert.deepEqual(await observeDrainQueues({ desired, accessToken, now }), allUnknown("request-invalid"));
      assert.deepEqual(
        await observeDrainQueues({ desired, accessToken, request: "fetch", now }),
        allUnknown("request-invalid")
      );
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(fetched, 0);
  });

  test("keeps concurrent PRs apart while both drain", async () => {
    const world = sandbox();
    const first = desiredFor(17);
    const second = desiredFor(18);
    world.deploy(first);
    world.deploy(second);
    revokeAll(world, first);
    world.tasks.set(queueName(second, cache), { tasks: [{}] });
    const [one, two] = await Promise.all([drain(world, first), drain(world, second)]);
    for (const topic of previewQueueTopics) {
      assert.deepEqual(one[topic], drainFor(false, "absent"));
      assert.deepEqual(two[topic], drainFor(topic === cache, "present"));
    }
    // A revoked policy of one PR never satisfies the other, and the reads of
    // one PR never name the other's resources.
    revoke(world, second, cache, world.queuePolicies.get(queueName(first, automation)));
    const third = await drain(world, second);
    assert.deepEqual(third[cache], drainFor(true, "absent"));
    world.queuePolicies.set(queueName(first, cache), {
      etag: "BwY=",
      bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(second, "api"), member(second, "worker")] }],
    });
    const fourth = await drain(world, first);
    assert.deepEqual(fourth[cache], { state: "unknown", reason: "queue-grants-foreign" });
  });

  test("never lets a drain option relax the normal inventory", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    revoke(world, desired, cache);
    revoke(world, desired, automation, { etag: "BwY=", bindings: [] });
    for (const extra of [{}, { drain: true }, { mode: "drain" }, { allowEmptyQueuePolicy: true }]) {
      const observed = await observe(world, desired, extra);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-grants-missing" });
      assert.deepEqual(observed[automation], { state: "unknown", reason: "queue-grants-missing" });
      assert.deepEqual(observed["workspace-paid-fulfillment"], presentFor(desired, "workspace-paid-fulfillment"));
    }
  });

  test("never carries paths, provider messages, task names or the token", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deploy(desired);
    revokeAll(world, desired);
    world.queues.delete(queueName(desired, cache));
    world.tasks.set(queueName(desired, holdCleanup), {
      tasks: [{ name: "projects/x/tasks/order-9-hold-2026", httpRequest: { body: "c2VjcmV0" } }],
    });
    const text = JSON.stringify(await drain(world, desired));
    for (const leak of ["https://", "projects/", accessToken, "NOT_FOUND", "order-9", "c2VjcmV0", bucket, "BwY="]) {
      assert.ok(!text.includes(leak), leak);
    }
  });
});

describe("observeQueueGrantTargets", () => {
  // Every plan here pins its own canonical etag, independent of the sandbox
  // default, unless the case is about the etag itself.
  const etag = "BwY=";
  const plan = (world, desired, extra = {}) =>
    observeQueueGrantTargets({ desired, accessToken, request: world.request, now, ...extra });
  const generationOf = (world, desired, topic) =>
    world.objects.get(previewQueueStateKey(desired.environment_id, topic)).generation;
  const targetFor = (world, desired, topic, { pending = false, enqueuers = "present", policyEtag = etag } = {}) => ({
    state: "present",
    value: {
      pending,
      enqueuers,
      policy_etag: policyEtag,
      state_generation: generationOf(world, desired, topic),
    },
  });
  const setEtag = (world, desired, topic, value) => {
    const key = queueName(desired, topic);
    world.queuePolicies.set(key, { ...world.queuePolicies.get(key), etag: value });
  };
  const deployPlanned = (world, desired, topics) => {
    world.deploy(desired, topics);
    for (const topic of topics ?? previewQueueTopics) setEtag(world, desired, topic, etag);
  };
  const revoke = (world, desired, topic, policy = { version: 1, etag }) =>
    world.queuePolicies.set(queueName(desired, topic), policy);

  test("reports pending, enqueuers, the policy etag and the pinned state generation", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    world.tasks.set(queueName(desired, cache), { tasks: [{ name: "x/tasks/order-secret-1" }] });
    const observed = await plan(world, desired);
    assert.deepEqual(Object.keys(observed), previewQueueTopics);
    for (const topic of previewQueueTopics) {
      assert.deepEqual(observed[topic], targetFor(world, desired, topic, { pending: topic === cache }));
      assert.deepEqual(Object.keys(observed[topic].value).sort(), [
        "enqueuers",
        "pending",
        "policy_etag",
        "state_generation",
      ]);
      assert.match(observed[topic].value.state_generation, /^[1-9][0-9]*$/);
    }
    assert.ok(!JSON.stringify(observed).includes("order-secret"));
  });

  test("keeps reporting the etag and pending after the grants are revoked", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    world.tasks.set(queueName(desired, holdCleanup), { nextPageToken: "opaque" });
    revoke(world, desired, cache, { etag: "Bwc=" });
    revoke(world, desired, holdCleanup, { etag: "AAAAAAAAAAE=", bindings: [] });
    const observed = await plan(world, desired);
    assert.deepEqual(observed[cache], targetFor(world, desired, cache, { enqueuers: "absent", policyEtag: "Bwc=" }));
    assert.deepEqual(
      observed[holdCleanup],
      targetFor(world, desired, holdCleanup, { pending: true, enqueuers: "absent", policyEtag: "AAAAAAAAAAE=" })
    );
    assert.deepEqual(observed[automation], targetFor(world, desired, automation));
  });

  test("reports absence exactly as the normal inventory does", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired, previewQueueTopics.filter((topic) => topic !== cache));
    const observed = await plan(world, desired);
    assert.deepEqual(observed[cache], { state: "absent" });
    assert.deepEqual(observed[automation], targetFor(world, desired, automation));
  });

  test("reports what moved between two calls", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    const first = await plan(world, desired);
    setEtag(world, desired, cache, "BwgB");
    world.putObject(previewQueueStateKey(desired.environment_id, automation), rowFor(desired, automation));
    revoke(world, desired, holdCleanup);
    const second = await plan(world, desired);
    assert.equal(second[cache].value.policy_etag, "BwgB");
    assert.equal(second[cache].value.state_generation, first[cache].value.state_generation);
    assert.notEqual(second[automation].value.state_generation, first[automation].value.state_generation);
    assert.equal(second[automation].value.policy_etag, first[automation].value.policy_etag);
    assert.deepEqual(first[holdCleanup].value.enqueuers, "present");
    assert.deepEqual(second[holdCleanup].value.enqueuers, "absent");
  });

  describe("requires a canonical base64 policy etag before reading tasks", () => {
    const cases = [
      ["a missing etag on a granted policy", (policy) => ({ version: policy.version, bindings: policy.bindings })],
      ["a non-string etag", (policy) => ({ ...policy, etag: 7 })],
      ["an empty etag", (policy) => ({ ...policy, etag: "" })],
      ["non-canonical trailing bits", (policy) => ({ ...policy, etag: "BwX=" })],
      ["missing padding", (policy) => ({ ...policy, etag: "BwY" })],
      ["URL-safe characters", (policy) => ({ ...policy, etag: "B_-Y" })],
      ["an inner space", (policy) => ({ ...policy, etag: "Bw Y=" })],
      ["a trailing newline", (policy) => ({ ...policy, etag: "BwY=\n" })],
      ["padding in the middle", (policy) => ({ ...policy, etag: "Bw==BwY=" })],
      ["only padding", (policy) => ({ ...policy, etag: "====" })],
      ["an etag over 256 characters", (policy) => ({ ...policy, etag: "A".repeat(260) })],
    ];
    for (const [name, change] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        deployPlanned(world, desired);
        world.tasks.set(queueName(desired, cache), { tasks: [{}] });
        const key = queueName(desired, cache);
        world.queuePolicies.set(key, change(world.queuePolicies.get(key)));
        const observed = await plan(world, desired);
        assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-etag-invalid" });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(key)));
        assert.deepEqual(observed[automation], targetFor(world, desired, automation));
      });
    }

    test("an empty revoked policy without a canonical etag", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      revoke(world, desired, cache, { etag: "BwX=", bindings: [] });
      revoke(world, desired, automation, { bindings: [] });
      const observed = await plan(world, desired);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "queue-etag-invalid" });
      assert.deepEqual(observed[automation], { state: "unknown", reason: "queue-unreadable" });
    });

    test("the longest accepted etag", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      const longest = Buffer.alloc(192, 7).toString("base64");
      assert.equal(longest.length, 256);
      setEtag(world, desired, cache, longest);
      const observed = await plan(world, desired);
      assert.equal(observed[cache].value.policy_etag, longest);
    });
  });

  describe("keeps the drain's policy and ownership checks", () => {
    const other = desiredFor(18);
    const cases = [
      [
        "a partial removal",
        (world, desired) =>
          revoke(world, desired, cache, {
            etag,
            bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(desired, "api")] }],
          }),
        "queue-grants-missing",
      ],
      [
        "another PR's enqueuer",
        (world, desired) =>
          revoke(world, desired, cache, {
            etag,
            bindings: [{ role: "roles/cloudtasks.enqueuer", members: [member(other, "api"), member(other, "worker")] }],
          }),
        "queue-grants-foreign",
      ],
      [
        "an unexpected policy field",
        (world, desired) => revoke(world, desired, cache, { etag, bindings: [], auditConfigs: [] }),
        "queue-unreadable",
      ],
      [
        "an unrecorded queue",
        (world, desired) => world.objects.delete(previewQueueStateKey(desired.environment_id, cache)),
        "queue-unowned",
      ],
      [
        "another PR's row under this PR's key",
        (world, desired) =>
          world.putObject(previewQueueStateKey(desired.environment_id, cache), rowFor(other, cache)),
        "state-foreign",
      ],
      [
        "an adopted row",
        (world, desired) =>
          world.putObject(previewQueueStateKey(desired.environment_id, cache), {
            ...rowFor(desired, cache),
            adopting: true,
          }),
        "state-adopted",
      ],
      [
        "an interrupted row",
        (world, desired) =>
          world.putObject(previewQueueStateKey(desired.environment_id, cache), {
            ...rowFor(desired, cache),
            status: "updating",
          }),
        "state-interrupted",
      ],
      [
        "a queue-level target",
        (world, desired) =>
          world.queues.set(queueName(desired, cache), {
            ...world.queues.get(queueName(desired, cache)),
            httpTarget: { uri: "https://evil.example/" },
          }),
        "queue-target-override",
      ],
      [
        "an unreadable queue policy",
        (world, desired) => world.queuePolicies.delete(queueName(desired, cache)),
        "queue-iam-unreadable",
      ],
    ];
    for (const [name, change, reason] of cases) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17);
        deployPlanned(world, desired);
        world.tasks.set(queueName(desired, cache), { tasks: [{}] });
        change(world, desired);
        const observed = await plan(world, desired);
        assert.deepEqual(observed[cache], { state: "unknown", reason });
        assert.ok(!tasksCalls(world).some(({ url }) => url.includes(queueName(desired, cache))));
      });
    }

    test("a live deploy lease keeps every topic unknown", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      world.putObject(`${stack}/${desired.environment_id}/__lease__.json`, { token: "deploy", expiresAt: now() + 1 });
      assert.deepEqual(await plan(world, desired), allUnknown("state-busy"));
    });

    test("a deploy that takes the lease while tasks are read", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      world.hooks.push((url) => {
        if (url.pathname.endsWith("/tasks")) {
          world.putObject(`${stack}/${desired.environment_id}/__lease__.json`, {
            token: "deploy",
            expiresAt: now() + 1,
          });
        }
      });
      assert.deepEqual(await plan(world, desired), allUnknown("state-busy"));
    });

    test("a state row rewritten while tasks are read", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      const key = previewQueueStateKey(desired.environment_id, cache);
      world.hooks.push((url) => {
        if (url.pathname.endsWith(`${desired.resources.queues[cache]}/tasks`)) {
          world.putObject(key, rowFor(desired, cache));
        }
      });
      const observed = await plan(world, desired);
      assert.deepEqual(observed[cache], { state: "unknown", reason: "state-changing" });
      assert.deepEqual(observed[automation], targetFor(world, desired, automation));
    });

    test("a desired environment that is not canonical or a malformed token", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      deployPlanned(world, desired);
      const tampered = {
        ...desired,
        resources: { ...desired.resources, queues: { ...desired.resources.queues, [cache]: "workspace-cache-invalidation" } },
      };
      assert.deepEqual(await plan(world, tampered), allUnknown("desired-invalid"));
      assert.deepEqual(await plan(world, desired, { accessToken: "bad token" }), allUnknown("credentials-invalid"));
      assert.equal(world.calls.length, 0);
    });
  });

  test("sends only reads and never falls back to fetch", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    await plan(world, desired);
    for (const { url, options } of world.calls) {
      assert.equal(options.redirect, "error");
      if (options.method === "POST") assert.match(url, /:getIamPolicy(\?|$)/);
      else assert.equal(options.method, "GET");
    }
    const original = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return Response.json({}, { status: 500 });
    };
    try {
      assert.deepEqual(await observeQueueGrantTargets(), allUnknown("desired-invalid"));
      assert.deepEqual(await observeQueueGrantTargets({ desired, accessToken, now }), allUnknown("request-invalid"));
      assert.deepEqual(
        await observeQueueGrantTargets({ desired, accessToken, request: "fetch", now }),
        allUnknown("request-invalid")
      );
    } finally {
      globalThis.fetch = original;
    }
    assert.equal(fetched, 0);
  });

  test("keeps concurrent PRs apart", async () => {
    const world = sandbox();
    const first = desiredFor(17);
    const second = desiredFor(18);
    deployPlanned(world, first);
    deployPlanned(world, second);
    for (const topic of previewQueueTopics) revoke(world, first, topic);
    setEtag(world, second, cache, "BwgB");
    world.tasks.set(queueName(second, cache), { tasks: [{}] });
    const [one, two] = await Promise.all([plan(world, first), plan(world, second)]);
    for (const topic of previewQueueTopics) {
      assert.deepEqual(one[topic], targetFor(world, first, topic, { enqueuers: "absent" }));
      assert.deepEqual(
        two[topic],
        targetFor(world, second, topic, { pending: topic === cache, policyEtag: topic === cache ? "BwgB" : etag })
      );
      assert.notEqual(one[topic].value.state_generation, two[topic].value.state_generation);
    }
    for (const { url } of world.calls) {
      assert.ok(!(url.includes(first.resources.queues[cache]) && url.includes(second.resources.queues[cache])));
    }
  });

  test("ignores any caller mode and never relaxes the other readers", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    revoke(world, desired, cache);
    const extras = [{ mode: "normal" }, { mode: { checkQueuePolicy: () => "present", value: () => ({}) } }, { drain: false }];
    const expected = await plan(world, desired);
    for (const extra of extras) {
      assert.deepEqual(await plan(world, desired, extra), expected);
      assert.deepEqual((await observe(world, desired, extra))[cache], {
        state: "unknown",
        reason: "queue-grants-missing",
      });
      const drained = await observeDrainQueues({ desired, accessToken, request: world.request, now, ...extra });
      assert.deepEqual(drained[cache], { state: "present", value: { pending: false, enqueuers: "absent" } });
    }
    assert.deepEqual(expected[cache], targetFor(world, desired, cache, { enqueuers: "absent" }));
  });

  test("never carries paths, provider messages, task names or the token", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    deployPlanned(world, desired);
    world.queues.delete(queueName(desired, cache));
    world.tasks.set(queueName(desired, holdCleanup), {
      tasks: [{ name: "projects/x/tasks/order-9-hold-2026", httpRequest: { body: "c2VjcmV0" } }],
    });
    const text = JSON.stringify(await plan(world, desired));
    for (const leak of ["https://", "projects/", accessToken, "NOT_FOUND", "order-9", "c2VjcmV0", bucket]) {
      assert.ok(!text.includes(leak), leak);
    }
  });
});

test("an absent queue still needs the same deleting generation after the provider read", async () => {
  const world = sandbox();
  const desired = desiredFor(17);
  world.deploy(desired);
  const key = previewQueueStateKey(desired.environment_id, cache);
  const row = { ...rowFor(desired, cache), status: "deleting" };
  world.putObject(key, row);
  const marker = { topic: cache, generation: world.objects.get(key).generation, digest: evidenceDigest(row) };
  const name = queueName(desired, cache);
  world.queues.delete(name);
  world.hooks.push(url => {
    if (url.pathname.endsWith(name)) world.putObject(key, row);
  });
  const result = await observeQueuesAfterInterruptedDelete({ desired, accessToken, request: world.request, now }, marker);
  assert.notEqual(world.objects.get(key).generation, marker.generation);
  assert.deepEqual(result[cache], { state: "unknown", reason: "state-changing" });
});
