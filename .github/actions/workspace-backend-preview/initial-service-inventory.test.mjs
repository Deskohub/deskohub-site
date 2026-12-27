import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewSettingsSecretLogicalIds,
  previewFrontendGrantLogicalId,
  previewQueueLogicalIds,
  previewQueueInvokerGrantLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deployFrontendGrant } from "./frontend-access.test-utils.mjs";
import { readPreviewFoundation, verifySettledFoundation } from "./foundation-inventory.mjs";
import { foundationSandbox } from "./foundation.test-utils.mjs";
import { verifyServicePrerequisites } from "./initial-service-inventory.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { desiredFor, queueName } from "./queue.test-utils.mjs";

const desired = desiredFor(12);
const sibling = desiredFor(123);
const queue = queueName(desired, "workspace-cache-invalidation");

const active = async () => {
  const world = foundationSandbox();
  const own = world.deploy(desired);
  const other = world.deploy(sibling);
  const foundation = await readPreviewFoundation(own.options);
  const version = {
    name: own.secret.live.name + "/versions/1",
    createTime: "2026-12-15T10:38:00Z",
    state: "ENABLED",
    replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
    etag: '"version-one"', clientSpecifiedPayloadChecksum: true,
  };
  const expected = { version: "1", etag: version.etag, createTime: version.createTime };
  own.versions.versions = [version];
  const settings = { ...version, name: own.settings.live.name + "/versions/1", etag: '"settings-version"' };
  own.settingsVersions.versions = [settings];
  foundation.settingsVersion = { ...expected, etag: settings.etag };
  const calls = [];
  const request = (input, init) => {
    const path = new URL(input).pathname;
    calls.push({ method: init.method, path });
    if (path === "/v1/" + version.name) return Response.json(version);
    if (path === "/v1/" + settings.name) return Response.json(settings);
    return world.request(input, init);
  };
  // Only live resources can be read under Alchemy's lease. State and
  // ownership of the pending row are checked separately by the adapter.
  world.queues.putObject(previewStateKey(desired.environment_id, "__lease__"), {
    token: "active", expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const reader = { desired, request, accessToken: own.options.accessToken };
  return {
    ...world, own, other, foundation, version, calls, reader, expected,
    check: () => verifyServicePrerequisites(reader, foundation, expected),
  };
};

describe("live prerequisites while adding the first services", () => {
  test("compares the accounts, secret, version, queue policies and absence of work with the foundation", async () => {
    const { other, calls, check } = await active();
    other.accounts.values().next().value.live.disabled = true;
    other.accessPolicy.bindings = [];
    assert.equal(await check(), true);
    assert.ok(calls.some(({ path }) => path.endsWith("/versions/1")));
    assert.ok(calls.some(({ path }) => path.endsWith("/tasks")));
    assert.ok(calls.every(({ path, method }) =>
      (method === "GET" || (method === "POST" && path.endsWith(":getIamPolicy"))) &&
      !path.includes("/storage/") && !path.includes(":access")));
  });

  for (const [label, change] of [
    ["replaced account", ({ own }) => { own.accounts.values().next().value.live.uniqueId = "109999999999999999999"; }],
    ["disabled runtime", ({ own }) => { own.accounts.values().next().value.live.disabled = true; }],
    ["changed frontend policy", ({ queues }) => { queues.invokerPolicies.get(desired.resources.service_accounts["frontend-invoker"]).etag = "AQI="; }],
    ["settings changed", ({ own }) => { own.settings.live.etag = '"another"'; }],
    ["settings reader changed", ({ own }) => { own.settingsPolicy.bindings[0].members.pop(); }],
    ["settings policy changed", ({ own }) => { own.settingsPolicy.etag = "AgME"; }],
    ["settings version changed", ({ own }) => { own.settingsVersions.versions[0].etag = '"changed"'; }],
    ["changed secret", ({ own }) => { own.secret.live.etag = '"another"'; }],
    ["foreign secret", ({ own, other }) => { own.secret.live.name = other.secret.live.name; }],
    ["missing secret accessor", ({ own }) => { own.accessPolicy.bindings[0].members.pop(); }],
    ["changed access policy", ({ own }) => { own.accessPolicy.etag = "AgQ="; }],
    ["unconfirmed version", ({ version }) => { version.clientSpecifiedPayloadChecksum = false; }],
    ["replacement version", ({ version }) => { version.etag = '"changed"'; }],
    ["new version", ({ own, version }) => { own.versions.versions.push({ ...version, name: "extra" }); }],
    ["task", ({ queues }) => queues.tasks.set(queue, { tasks: [{ name: queue + "/tasks/pending" }] })],
    ["changed queue policy", ({ queues }) => { queues.queuePolicies.get(queue).etag = "AgQ="; }],
    ["early publisher", ({ queues }) => { queues.queuePolicies.get(queue).bindings.push({
      role: "roles/cloudtasks.enqueuer", members: ["serviceAccount:" + desired.resources.service_accounts.api],
    }); }],
    ["absent queues", ({ queues }) => queues.queues.clear()],
    ["sibling request", ({ reader }) => { reader.desired = sibling; }],
    ["unavailable provider", ({ reader }) => { reader.request = () => { throw new Error("unavailable"); }; }],
  ]) {
    test("refuses " + label, async () => {
      const fixture = await active();
      change(fixture);
      assert.equal(await fixture.check(), false);
    });
  }
});

describe("the foundation after the first services settle", () => {
  const deployment = "dpl_one";
  const updated = [
    ...Object.values(previewAccountLogicalIds),
    ...Object.values(previewDatabaseSecretLogicalIds.accessors),
    ...Object.values(previewSettingsSecretLogicalIds.accessors),
  ];
  const check = async (changed) => {
    const { queues, reader, foundation, expected } = await active();
    queues.objects.delete(previewStateKey(desired.environment_id, "__lease__"));
    const { policy } = deployFrontendGrant(queues, desired, deployment);
    const generations = { ...foundation.generations };
    for (const id of changed) {
      const key = previewStateKey(desired.environment_id, id);
      queues.putObject(key, queues.objects.get(key).body);
      generations[id] = queues.objects.get(key).generation;
    }
    const receipt = { generations, grants: { [previewFrontendGrantLogicalId]: policy.etag } };
    return verifySettledFoundation(reader, foundation, expected, receipt, deployment);
  };

  test("accepts new generations for every account and all database and settings accessors", async () => {
    assert.equal(await check(updated), true);
  });

  for (const id of updated) {
    test("rejects a receipt missing the service dependencies on " + id, async () => {
      assert.equal(await check(updated.filter((entry) => entry !== id)), false);
    });
  }

  for (const id of [
    ...Object.values(previewQueueLogicalIds),
    previewQueueInvokerGrantLogicalIds.tokenCreator,
    ...Object.values(previewQueueInvokerGrantLogicalIds.actAs),
    previewDatabaseSecretLogicalIds.secret,
    previewSettingsSecretLogicalIds.secret,
  ]) {
    test("rejects an unrelated rewrite even if the receipt agrees on " + id, async () => {
      assert.equal(await check([...updated, id]), false);
    });
  }
});
