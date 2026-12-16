import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewFoundationLogicalIds,
  previewQueueLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewFoundation } from "./foundation-inventory.mjs";
import { foundationSandbox } from "./foundation.test-utils.mjs";
import { desiredFor, queueName } from "./queue.test-utils.mjs";
import { previewStagePrefix, previewStateKey } from "./preview-state.mjs";

const desired = desiredFor(12);
const sibling = desiredFor(123);
const topic = "workspace-cache-invalidation";
const queue = queueName(desired, topic);
const prefix = previewStagePrefix(desired.environment_id);
const key = (id) => previewStateKey(desired.environment_id, id);
const accountKey = key(previewAccountLogicalIds.api);
const queueKey = key(previewQueueLogicalIds[topic]);
const grantKey = key(previewDatabaseSecretLogicalIds.accessors.api);
const secretKey = key(previewDatabaseSecretLogicalIds.secret);
const service = `projects/${desired.resources.project}/locations/${desired.resources.region}/services/${desired.resources.services.api}`;

const fixture = () => {
  const world = foundationSandbox();
  const own = world.deploy(desired);
  const other = world.deploy(sibling);
  return { ...world, own, other };
};

const stageListing = (url) => url.hostname === "storage.googleapis.com" && url.searchParams.get("prefix") === prefix;

describe("first draining foundation", () => {
  test("pins all state rows, direct policies, account identities and the empty secret", async () => {
    const { own, other, calls } = fixture();
    const [one, two] = await Promise.all([own, other].map(({ options }) => readPreviewFoundation(options)));
    assert.ok(one);
    assert.ok(two);
    assert.notDeepEqual(one, two);
    assert.deepEqual(one.generations, own.receipt);
    assert.deepEqual(Object.keys(one.generations).sort(), [...previewFoundationLogicalIds].sort());
    assert.deepEqual(one.accounts.api, {
      generation: own.receipt[previewAccountLogicalIds.api],
      uniqueId: own.accounts.values().next().value.live.uniqueId,
    });
    assert.equal(one.database.etag, own.secret.live.etag);
    assert.equal(one.access, own.accessPolicy.etag);
    assert.equal(one.accountPolicies.api, "AgME");
    assert.equal(one.queuePolicies[topic], "BwU=");
    assert.equal(calls.filter(({ url }) => stageListing(url)).length, 2);
    for (const { url, init } of calls) {
      assert.ok(init.method === "GET" || (init.method === "POST" && url.pathname.endsWith(":getIamPolicy")));
      assert.doesNotMatch(url.pathname, /:access|\/keys$|versions\//);
      assert.equal(init.redirect, "error");
    }
    const result = JSON.stringify(one);
    for (const value of [desired.environment_id, own.options.accessToken, "serviceAccount:", "@", "projects/"]) {
      assert.ok(!result.includes(value));
    }
  });

  test("a missing or malformed receipt cannot authorize even the first read", async () => {
    const { own, calls } = fixture();
    const omit = { ...own.receipt };
    delete omit[previewAccountLogicalIds.api];
    for (const receipt of [
      undefined, {}, omit, { ...own.receipt, other: "1" },
      ...[17, "0", "012", "17\n", "", null].map((value) => ({ ...own.receipt, [previewAccountLogicalIds.api]: value })),
    ]) {
      assert.equal(await readPreviewFoundation({ ...own.options, receipt }), undefined);
    }
    for (const override of [{ request: undefined }, { accessToken: "" }, { desired: {} }, { now: true }]) {
      assert.equal(await readPreviewFoundation({ ...own.options, ...override }), undefined);
    }
    assert.equal(calls.length, 0);
  });

  for (const [label, change] of [
    ["the sibling's receipt", ({ own, other }) => { own.options.receipt = other.receipt; }],
    ["an extra row", ({ queues }) => queues.putObject(key("Foreign"), {})],
    ["an output", ({ queues }) => queues.putObject(key("__stack_output__"), {})],
    ["a lease left behind", ({ queues }) => queues.putObject(key("__lease__"), { token: "expired", expiresAt: 1 })],
    ["an early service", ({ services }) => services.push({ name: service })],
    ["an early revision", ({ revisions }) => revisions.push({ name: service + "/revisions/" + desired.environment_id + "-api-10" })],
    ["a task", ({ queues }) => queues.tasks.set(queue, { tasks: [{ name: queue + "/tasks/pending" }] })],
    ["an unowned account", ({ accounts }) => {
      const email = desired.environment_id + "-extra@" + desired.resources.project + ".iam.gserviceaccount.com";
      const name = "projects/" + desired.resources.project + "/serviceAccounts/" + email;
      accounts.set(name, { live: { name, projectId: desired.resources.project, email } });
    }],
    ["an extra secret", ({ secrets }) => secrets.set("projects/" + desired.resources.project + "/secrets/" + desired.environment_id + "-extra", {})],
    ["an account with an unexpected grant", ({ queues }) => {
      queues.invokerPolicies.get(desired.resources.service_accounts.api).bindings = [
        { role: "roles/iam.serviceAccountUser", members: ["user:someone@example.invalid"] },
      ];
    }],
    ["a direct project grant", ({ projectPolicy }) => {
      projectPolicy.bindings.push({
        role: "roles/viewer", members: ["serviceAccount:" + desired.resources.service_accounts.api],
      });
    }],
    ["a queue enqueuer", ({ queues }) => {
      queues.queuePolicies.get(queue).bindings.push({
        role: "roles/cloudtasks.enqueuer",
        members: ["api", "worker"].map((runtime) => "serviceAccount:" + desired.resources.service_accounts[runtime]),
      });
    }],
    ["an unexpected account ID", ({ own }) => { own.accounts.values().next().value.live.uniqueId = "109999999999999999999"; }],
    ["a database secret version", ({ own }) => { own.versions.versions = [{ name: own.secret.live.name + "/versions/1" }]; }],
    ["a foreign database owner", ({ own }) => { own.secret.live.labels["alchemy-stage"] = sibling.environment_id; }],
    ["the wrong database access", ({ own }) => { own.accessPolicy.bindings[0].members.pop(); }],
    ["a missing grant", ({ queues }) => queues.objects.delete(grantKey)],
    ["a pending grant", ({ queues }) => { queues.objects.get(grantKey).body.status = "creating"; }],
    ["a different database grant", ({ queues }) => { queues.objects.get(grantKey).body.attr.name = "foreign"; }],
    ["a wrong queue name", ({ queues }) => { queues.objects.get(queueKey).body.props.queueId = "wrong"; }],
    ["a generation change", ({ queues }) => { queues.objects.get(secretKey).generation = "999999"; }],
  ]) {
    test("refuses " + label + " without affecting another PR at the same head", async () => {
      const world = fixture();
      change(world);
      const [one, two] = await Promise.all([world.own, world.other].map(({ options }) => readPreviewFoundation(options)));
      assert.equal(one, undefined);
      assert.ok(two);
    });
  }

  test("a project enqueue grant blocks every new foundation", async () => {
    const world = fixture();
    world.projectPolicy.bindings.push({ role: "roles/cloudtasks.enqueuer", members: ["user:someone@example.invalid"] });
    for (const { options } of [world.own, world.other]) assert.equal(await readPreviewFoundation(options), undefined);
  });

  for (const [label, during] of [
    ["a continued listing", () => Response.json({ nextPageToken: "maybe" })],
    ["a repeated key", ({ queues }) => Response.json({ items: [...queues.objects]
      .filter(([name]) => name.startsWith(prefix)).map(([, { generation }]) => ({ name: accountKey, generation })) })],
    ["a transport failure", () => { throw new Error("private provider error"); }],
    ["a disappearing row", ({ queues }) => queues.objects.delete(queueKey)],
    ["a new lease", ({ queues }) => queues.putObject(key("__lease__"), {})],
    ["a generation change after all direct reads", ({ queues }) => { queues.objects.get(accountKey).generation = "999999"; }],
  ]) {
    test("refuses " + label + " at the final listing", async () => {
      const world = fixture();
      let count = 0;
      world.hooks.push((url) => {
        if (stageListing(url) && ++count === 2) {
          const result = during(world);
          if (result instanceof Response) return result;
          return world.queues.request(url.href, { method: "GET" });
        }
      });
      assert.equal(await readPreviewFoundation(world.own.options), undefined);
      assert.equal(count, 2);
    });
  }
});
