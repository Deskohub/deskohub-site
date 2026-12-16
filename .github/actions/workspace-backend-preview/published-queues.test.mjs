import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment, previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { readNewlyPublishedQueues, readPublishedQueues } from "./published-queues.mjs";
import { deployQueueGrants, enqueueGrantFor, enqueueGrantKey } from "./published-queues.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { previewQueueStateKey } from "./queue-inventory.mjs";
import { accessToken, desiredFor, now, queueName, rowFor, sandbox, sha } from "./queue.test-utils.mjs";

/** A sandbox where the PR serves and publishes to every queue. */
const published = (world = sandbox(), pr = 17, desired = desiredFor(pr)) => {
  world.deploy(desired);
  // A distinct canonical etag for every PR's every queue policy.
  previewQueueTopics.forEach((topic, index) => {
    world.queuePolicies.get(queueName(desired, topic)).etag = Buffer.from([pr, index]).toString("base64");
  });
  const grants = deployQueueGrants(world, desired);
  return { world, desired, grants };
};

const read = ({ world, desired }, extra = {}) =>
  readPublishedQueues({ desired, accessToken, request: world.request, now, ...extra });

const generationOf = (world, key) => world.objects.get(key).generation;
const isGrantRead = (url) => url.searchParams.get("alt") === "media" &&
  decodeURIComponent(url.pathname).includes("Enqueuer");
const leaseKey = (desired) => previewStateKey(desired.environment_id, "__lease__");

/** Runs `change` once, after the first request `when` matches. */
const once = (world, when, change) => {
  let done = false;
  world.hooks.push((url, options) => {
    if (!done && when(url, options)) {
      done = true;
      change();
    }
  });
};

describe("published queues", () => {
  test("pins every queue row, producer grant row and policy etag, and nothing else", async () => {
    const preview = published();
    const { world, desired, grants } = preview;
    const result = await read(preview);
    assert.ok(result);
    const expected = {};
    for (const topic of previewQueueTopics) {
      expected[previewQueueLogicalIds[topic]] = generationOf(world, previewQueueStateKey(desired.environment_id, topic));
      for (const enqueuer of previewQueueEnqueuers[topic]) {
        expected[enqueueGrantKey(desired, topic, enqueuer).logicalId] = generationOf(world, grants[topic][enqueuer]);
      }
    }
    assert.deepEqual(result.generations, expected);
    assert.equal(Object.keys(result.generations).length, previewQueueTopics.length + 8);
    assert.deepEqual(result.queuePolicies, Object.fromEntries(previewQueueTopics.map((topic) => [
      topic, world.queuePolicies.get(queueName(desired, topic)).etag,
    ])));
    assert.deepEqual(Object.keys(result), ["generations", "queuePolicies"]);
    // Reads only: storage and Cloud Tasks GETs, and getIamPolicy POSTs.
    for (const { url, options } of world.calls) {
      const method = options.method ?? "GET";
      assert.ok(method === "GET" || url.includes(":getIamPolicy"), url);
    }
  });

  test("pending tasks neither refuse nor change the published identity", async () => {
    const preview = published();
    const quiet = await read(preview);
    for (const topic of previewQueueTopics) {
      preview.world.tasks.set(queueName(preview.desired, topic), { tasks: [{}] });
    }
    assert.deepEqual(await read(preview), quiet);
    // Depth that changes between the two queue samples is not drift either.
    once(preview.world, isGrantRead, () => preview.world.tasks.clear());
    assert.deepEqual(await read(preview), quiet);
  });

  test("a later read follows a replaced policy etag or row generation", async () => {
    const preview = published();
    const { world, desired, grants } = preview;
    const first = await read(preview);
    const topic = previewQueueTopics[1];
    world.queuePolicies.get(queueName(desired, topic)).etag = "CAk=";
    const policy = await read(preview);
    assert.equal(policy.queuePolicies[topic], "CAk=");
    assert.deepEqual(policy.generations, first.generations);

    const key = grants[topic].worker;
    world.putObject(key, world.objects.get(key).body);
    const row = await read(preview);
    assert.notDeepEqual(row.generations, policy.generations);
    assert.equal(row.generations[enqueueGrantKey(desired, topic, "worker").logicalId], generationOf(world, key));
  });

  test("refuses invalid input before any request", async () => {
    const preview = published();
    const { world, desired } = preview;
    world.calls.length = 0;
    for (const options of [
      undefined, {}, { desired, accessToken, request: "fetch" },
      { desired, accessToken: "", request: world.request },
      { desired: { ...desired, environment_id: "wp-000000-1" }, accessToken, request: world.request },
      { desired, accessToken, request: world.request, now: 5 },
    ]) {
      assert.equal(await readPublishedQueues(options), undefined);
    }
    assert.deepEqual(world.calls, []);
  });
});

describe("absent, foreign or partial evidence", () => {
  const cases = {
    "a missing queue and its rows": ({ world, desired, grants }) => {
      const topic = previewQueueTopics[2];
      world.objects.delete(previewQueueStateKey(desired.environment_id, topic));
      world.queues.delete(queueName(desired, topic));
      for (const key of Object.values(grants[topic])) world.objects.delete(key);
    },
    "a queue the stage does not record": ({ world, desired }) => {
      world.objects.delete(previewQueueStateKey(desired.environment_id, previewQueueTopics[0]));
    },
    "a queue row adopted from another owner": ({ world, desired }) => {
      const topic = previewQueueTopics[0];
      world.putObject(previewQueueStateKey(desired.environment_id, topic), { ...rowFor(desired, topic), adopting: true });
    },
    "an unpublished queue whose grant rows are gone": ({ world, desired, grants }) => {
      const topic = previewQueueTopics[3];
      world.queuePolicies.get(queueName(desired, topic)).bindings = [];
      for (const key of Object.values(grants[topic])) world.objects.delete(key);
    },
    "a revoked policy that the stage still records": ({ world, desired }) => {
      world.queuePolicies.get(queueName(desired, previewQueueTopics[3])).bindings = [];
    },
    "a policy granting only one producer": ({ world, desired }) => {
      const topic = "workspace-paid-fulfillment";
      world.queuePolicies.get(queueName(desired, topic)).bindings[0].members.pop();
    },
    "a missing producer grant row": ({ world, grants }) => {
      world.objects.delete(grants["workspace-late-payment-recovery"].api);
    },
    "a grant row for another PR's runtime": ({ world, desired, grants }) => {
      const topic = "workspace-cache-invalidation";
      const { logicalId } = enqueueGrantKey(desired, topic, "api");
      world.putObject(grants[topic].api, memberRow(logicalId, enqueueGrantFor(desiredFor(18), topic, "api")));
    },
    "an unsettled grant row": ({ world, grants }) => {
      const key = grants["workspace-email-automation-unit"].worker;
      world.putObject(key, { ...world.objects.get(key).body, status: "updating" });
    },
    "a stray worker grant row on hold cleanup": ({ world, desired }) => {
      const topic = "workspace-reservation-hold-cleanup";
      const { logicalId, key } = enqueueGrantKey(desired, topic, "worker");
      world.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, "worker")));
    },
    "an unused API grant row on automation": ({ world, desired }) => {
      const topic = "workspace-email-automation-unit";
      const { logicalId, key } = enqueueGrantKey(desired, topic, "api");
      world.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, "api")));
    },
    "a noncanonical policy etag": ({ world, desired }) => {
      world.queuePolicies.get(queueName(desired, previewQueueTopics[4])).etag = "not base64!";
    },
    "a busy deploy lease": ({ world, desired }) => {
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 60_000 });
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    test(`refuses ${name}`, async () => {
      const preview = published();
      assert.ok(await read(preview));
      change(preview);
      assert.equal(await read(preview), undefined);
    });
  }

  test("refuses the hold cleanup worker grant even when the queue policy also names the worker", async () => {
    const preview = published();
    const { world, desired } = preview;
    const topic = "workspace-reservation-hold-cleanup";
    const { logicalId, key } = enqueueGrantKey(desired, topic, "worker");
    world.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, "worker")));
    world.queuePolicies.get(queueName(desired, topic)).bindings[0].members
      .push(`serviceAccount:${desired.resources.service_accounts.worker}`);
    assert.equal(await read(preview), undefined);
  });
});

describe("stable evidence around the reads", () => {
  // Each change, and whether the state it leaves is itself published.
  const drift = {
    "a lease taken during the grant reads": [({ world, desired }) =>
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 60_000 }), false],
    "a queue policy replaced during the grant reads": [({ world, desired }) => {
      world.queuePolicies.get(queueName(desired, previewQueueTopics[0])).etag = "CAk=";
    }, true],
    "a queue row rewritten during the grant reads": [({ world, desired }) => {
      const key = previewQueueStateKey(desired.environment_id, previewQueueTopics[1]);
      world.putObject(key, world.objects.get(key).body);
    }, true],
    "a grant row rewritten during the grant reads": [({ world, grants }) => {
      const key = grants["workspace-paid-fulfillment"].api;
      world.putObject(key, world.objects.get(key).body);
    }, true],
    "a grant removed from the queue policy during the grant reads": [({ world, desired }) => {
      world.queuePolicies.get(queueName(desired, "workspace-paid-fulfillment")).bindings = [];
    }, false],
    "a stray grant row added during the grant reads": [({ world, desired }) => {
      const topic = "workspace-reservation-hold-cleanup";
      const { logicalId, key } = enqueueGrantKey(desired, topic, "worker");
      world.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, "worker")));
    }, false],
  };
  for (const [name, [change, settles]] of Object.entries(drift)) {
    test(`refuses ${name}`, async () => {
      const preview = published();
      const before = await read(preview);
      once(preview.world, isGrantRead, () => change(preview));
      assert.equal(await read(preview), undefined);
      const after = await read(preview);
      if (!settles) return assert.equal(after, undefined);
      assert.ok(after);
      assert.notDeepEqual(after, before);
    });
  }

  test("a lapsed lease is no drift", async () => {
    const preview = published();
    const { world, desired } = preview;
    const expected = await read(preview);
    world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() - 1 });
    assert.deepEqual(await read(preview), expected);
  });

  test("an unreadable provider answer is doubt, never a throw", async () => {
    const preview = published();
    const request = preview.world.request;
    let calls = 0;
    const failing = async (input, init) => {
      if (++calls === 9) throw new Error("socket closed for stub-access-token");
      return request(input, init);
    };
    assert.equal(await readPublishedQueues({ desired: preview.desired, accessToken, request: failing, now }), undefined);
  });
});

describe("sibling previews", () => {
  test("same-head siblings each pin only their own queues and grants", async () => {
    const world = sandbox();
    const desiredOf = (pr) => desiredPreviewEnvironment({
      repository_id: 1015951989, pr_number: pr, head_sha: sha("a"), head_ref: `feat/pr-${pr}`,
    });
    const own = published(world, 17, desiredOf(17));
    const sibling = published(world, 18, desiredOf(18));
    const [first, other] = await Promise.all([read(own), read(sibling)]);
    assert.ok(first && other);
    assert.notDeepEqual(first.queuePolicies, other.queuePolicies);
    assert.equal(new Set([...Object.values(first.generations), ...Object.values(other.generations)]).size,
      Object.keys(first.generations).length * 2);

    // The sibling stops publishing and moves its rows; the own preview holds.
    world.objects.delete(sibling.grants["workspace-cache-invalidation"].worker);
    world.putObject(previewQueueStateKey(sibling.desired.environment_id, previewQueueTopics[0]),
      rowFor(sibling.desired, previewQueueTopics[0]));
    world.tasks.set(queueName(sibling.desired, previewQueueTopics[0]), { tasks: [{}] });
    assert.deepEqual(await read(own), first);
    assert.equal(await read(sibling), undefined);

    // Its lease is its own as well.
    world.putObject(leaseKey(sibling.desired), { token: "deploy", expiresAt: now() + 60_000 });
    assert.deepEqual(await read(own), first);
  });
});

for (const repeat of ["binding", "member"]) {
  test("a duplicate queue policy " + repeat + " cannot confirm publishing", async () => {
    const preview = published();
    const policy = preview.world.queuePolicies.get(queueName(preview.desired, previewQueueTopics[0]));
    const [binding] = policy.bindings;
    if (repeat === "binding") policy.bindings.push(structuredClone(binding));
    else binding.members.push(binding.members[0]);
    assert.equal(await read(preview), undefined);
  });
}

test("the first rollout must still be empty after reading producer grants, while reuse tolerates traffic", async () => {
  const { world, desired } = published();
  const input = { desired, accessToken, request: world.request, now };
  const expected = await readPublishedQueues(input);
  assert.ok(expected);
  assert.deepEqual(await readNewlyPublishedQueues(input), expected);
  once(world, isGrantRead, () => {
    world.tasks.set(queueName(desired, previewQueueTopics[0]), { tasks: [{}] });
  });
  assert.equal(await readNewlyPublishedQueues(input), undefined);
  assert.deepEqual(await readPublishedQueues(input), expected);
  once(world, isGrantRead, () => world.tasks.clear());
  assert.equal(await readNewlyPublishedQueues(input), undefined);
  assert.equal(world.tasks.size, 1);
});
