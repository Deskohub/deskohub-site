import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewQueueEnqueuers, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyLiveDrainQueues, verifyLivePublishingQueues } from "./queue-inventory.mjs";
import { accessToken, desiredFor, member, queueName, sandbox } from "./queue.test-utils.mjs";

const cache = "workspace-cache-invalidation";
const cleanup = "workspace-reservation-hold-cleanup";
const email = "workspace-email-automation-unit";
const grant = (desired, enqueuers) => ({
  role: "roles/cloudtasks.enqueuer",
  members: enqueuers.map((role) => member(desired, role)),
});

function progress(pr = 12) {
  const desired = desiredFor(pr);
  const world = sandbox();
  world.deploy(desired);
  const options = { desired, accessToken, request: world.request };
  const expected = {};
  const set = (topic, enqueuers) => {
    const etag = Buffer.from([previewQueueTopics.indexOf(topic), enqueuers.length]).toString("base64");
    expected[topic] = { etag, enqueuers: [...enqueuers] };
    world.queuePolicies.set(queueName(desired, topic), {
      etag, ...(enqueuers.length ? { bindings: [grant(desired, enqueuers)] } : {}),
    });
  };
  for (const topic of previewQueueTopics) set(topic, []);
  const policy = (topic) => world.queuePolicies.get(queueName(desired, topic));
  const check = () => verifyLivePublishingQueues(options, expected);
  return { desired, world, options, expected, set, policy, check };
}

describe("first publishing while Alchemy holds the stage lease", () => {
  test("accepts only the independently observed progress, including a worker-first grant", async () => {
    const { desired, expected, world, options, set, policy, check } = progress();
    const before = Object.fromEntries(previewQueueTopics.map((topic) => [topic, expected[topic].etag]));
    assert.equal(await verifyLiveDrainQueues(options, before), true);
    assert.equal(await check(), true);
    set(cache, ["worker"]);
    assert.equal(await check(), true);
    assert.equal(await verifyLiveDrainQueues(options, before), false);
    assert.equal(await verifyLivePublishingQueues(options, progress().expected), false);
    set(cache, ["api", "worker"]);
    policy(cache).bindings[0].members.reverse();
    assert.equal(await check(), true);
    for (const topic of previewQueueTopics) set(topic, previewQueueEnqueuers[topic]);
    assert.equal(await check(), true);
    assert.ok(world.calls.length > 0);
    for (const { url, options } of world.calls) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://cloudtasks.googleapis.com");
      assert.ok(previewQueueTopics.some((topic) =>
        ["", "/tasks", ":getIamPolicy"].some((suffix) =>
          parsed.pathname === "/v2/" + queueName(desired, topic) + suffix)));
      assert.equal(options.redirect, "error");
      if (parsed.pathname.endsWith("/tasks")) {
        assert.equal(parsed.searchParams.get("fields"), "tasks(name),nextPageToken");
        assert.equal(parsed.searchParams.get("responseView"), "BASIC");
      }
      if (parsed.pathname.endsWith(":getIamPolicy")) {
        assert.equal(options.method, "POST");
        assert.deepEqual(JSON.parse(options.body), { options: { requestedPolicyVersion: 3 } });
      } else assert.equal(options.method, "GET");
    }
  });

  for (const [description, alter] of [
    ["absent topic", (x) => { delete x[cache]; }],
    ["extra topic", (x) => { x.foreign = x[cache]; }],
    ["extra fields", (x) => { x[cache].role = "worker"; }],
    ["wrong shape", (x) => { x[cache].enqueuers = "api"; }],
    ["repeated producer", (x) => { x[cache].enqueuers = ["api", "api"]; }],
    ["unknown producer", (x) => { x[cache].enqueuers = ["frontend"]; }],
    ["reversed producer order", (x) => { x[cache].enqueuers = ["worker", "api"]; }],
    ["worker on hold cleanup", (x) => { x[cleanup].enqueuers = ["worker"]; }],
    ["api on automation", (x) => { x[email].enqueuers = ["api"]; }],
    ["noncanonical etag", (x) => { x[cache].etag = "AAAAA"; }],
  ]) {
    test("rejects a progress report before reads for " + description, async () => {
      const { world, expected, check } = progress();
      alter(expected);
      assert.equal(await check(), false);
      assert.equal(world.calls.length, 0);
    });
  }

  for (const [description, alter] of [
    ["changed etag", (p) => { p.etag = "AgQ="; }],
    ["missing etag", (p) => { delete p.etag; }],
    ["a skipped grant", (p) => { p.bindings = []; }],
    ["a future grant", (p, d) => { p.bindings = [grant(d, ["worker", "api"])]; }],
    ["the wrong grant", (p, d) => { p.bindings = [grant(d, ["worker"])]; }],
    ["duplicate binding", (p) => { p.bindings.push(p.bindings[0]); }],
    ["duplicate member", (p) => { p.bindings[0].members.push(p.bindings[0].members[0]); }],
    ["another PR", (p) => { p.bindings = [grant(desiredFor(123), ["api"])]; }],
    ["a public member", (p) => { p.bindings[0].members = ["allUsers"]; }],
    ["a different role", (p) => { p.bindings[0].role = "roles/cloudtasks.viewer"; }],
    ["a conditional binding", (p) => { p.bindings[0].condition = {}; }],
    ["extra binding data", (p) => { p.bindings[0].other = true; }],
    ["non-policy fields", (p) => { p.more = "unexpected"; }],
  ]) {
    test("refuses " + description + " without reading that queue's tasks", async () => {
      const { set, policy, desired, world, check } = progress();
      set(cache, ["api"]);
      alter(policy(cache), desired);
      assert.equal(await check(), false);
      assert.ok(!world.calls.some(({ url }) => url.includes(queueName(desired, cache) + "/tasks")));
    });
  }

  for (const [description, alter] of [
    ["missing queue", (world, name) => world.queues.delete(name)],
    ["paused queue", (world, name) => { world.queues.get(name).state = "PAUSED"; }],
    ["routing override", (world, name) => { world.queues.get(name).httpTarget = {}; }],
    ["retry drift", (world, name) => { world.queues.get(name).retryConfig.maxAttempts = 2; }],
    ["missing policy", (world, name) => world.queuePolicies.delete(name)],
    ["pending task", (world, name) => world.tasks.set(name, { tasks: [{}] })],
    ["unseen task page", (world, name) => world.tasks.set(name, { nextPageToken: "page" })],
    ["unreadable task response", (world, name) => world.tasks.set(name, { error: {} })],
  ]) {
    test("stops on " + description + " without blocking a same-head sibling", async () => {
      const a = progress();
      const b = progress(123);
      alter(a.world, queueName(a.desired, cache));
      assert.deepEqual(await Promise.all([a.check(), b.check()]), [false, true]);
    });
  }

  test("refuses malformed input and a moved progress report", async () => {
    const { expected, options, world, check } = progress();
    for (const value of [undefined, {}, null, { ...options, request: undefined },
      { ...options, accessToken: "bad token" }, { ...options, desired: { ...options.desired, environment_id: "other" } }]) {
      assert.equal(await verifyLivePublishingQueues(value, expected), false);
    }
    assert.equal(world.calls.length, 0);
    world.hooks.push(() => { expected[cache].etag = "CQQ="; });
    assert.equal(await check(), false);
  });
});

test("an unreadable task envelope cannot prove an empty queue before services either", async () => {
  const { desired, world, options, expected } = progress();
  const policies = Object.fromEntries(previewQueueTopics.map((topic) => [topic, expected[topic].etag]));
  world.tasks.set(queueName(desired, cache), { error: {} });
  assert.equal(await verifyLiveDrainQueues(options, policies), false);
});
