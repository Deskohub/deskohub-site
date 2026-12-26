import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readPreviewRecordStage,
  heldPreviewRecordStage,
} from "./deployment-stage.mjs";
import {
  recordStageWorld,
  oldRecord,
  currentRecord,
} from "./deployment-stage.test-utils.mjs";
import { verifyFoundationIdentities } from "./identity-residue.mjs";

const current = (phase = "frontend") => ({
  deploymentId: currentRecord,
  phase,
});
const prior = { deploymentId: oldRecord, phase: "services" };
const paired = () => recordStageWorld([prior, current()]);
const inspect = (sample) => readPreviewRecordStage(sample.input);
const held = (sample) => heldPreviewRecordStage(sample.input);
const raw = (rows) => Object.fromEntries([...rows]);
const versions = (sample) => raw(sample.world.objects);
const folders = (sample) =>
  sample.calls.filter(
    ({ url }) => url.searchParams.get("prefix") === sample.prefix
  );
const absent = async (sample) => {
  assert.equal(await inspect(sample), undefined);
  sample.putLease(sample.prefix);
  assert.equal(await held(sample), undefined);
};

for (const deployments of [
  [],
  [current("empty")],
  [current("services")],
  [current()],
  [prior, current("empty")],
  [prior, current("services")],
  [prior, current()],
]) {
  const description =
    deployments.map((r) => r.phase).join(" / ") || "no records";
  test(
    "complete record inventory in its own stage with " + description,
    async () => {
      const sample = recordStageWorld(deployments);
      const snapshot = structuredClone(versions(sample));
      const result = await inspect(sample);
      assert.ok(result);
      assert.deepEqual(result.generations, sample.generations);
      assert.deepEqual(result.accounts, sample.accountRows);
      assert.deepEqual(
        result.records.map(({ deploymentId, phase }) => ({
          deploymentId,
          phase,
        })),
        deployments
      );
      for (const [index, record] of result.records.entries()) {
        const source = sample.records[index];
        assert.equal(
          record.secret.generation,
          sample.generations[source.row.logicalId]
        );
        assert.equal(record.secret.etag, source.secret.etag);
        assert.equal(record.secret.policyEtag, source.policy.etag);
      }
      assert.ok(
        [
          result,
          result.accounts,
          result.generations,
          result.records,
          ...result.records,
          ...Object.values(result.accounts),
        ].every(Object.isFrozen)
      );
      assert.deepEqual(versions(sample), snapshot);
      assert.equal(folders(sample).length, 2);
      assert.equal(await held(sample), undefined);
      assert.equal(
        await verifyFoundationIdentities(sample.input),
        !deployments.length
      );
      sample.putLease(sample.prefix);
      assert.equal(await inspect(sample), undefined);
      assert.deepEqual(await held(sample), result);
      assert.ok(
        sample.calls.every(
          ({ url, init }) =>
            init.method === "GET" &&
            !init.body &&
            !url.href.includes("/versions")
        )
      );
    }
  );
}

test("unrelated environments and siblings never contribute rows or grants", async () => {
  const sample = paired();
  const sibling = recordStageWorld([current()], 18);
  for (const [name, row] of sibling.world.objects)
    sample.world.objects.set(name, row);
  for (const [id, account] of sibling.accounts)
    sample.accounts.set(id, account);
  for (const id of sibling.secretNames) sample.secretNames.add(id);
  const result = await inspect(sample);
  assert.deepEqual(result?.generations, sample.generations);
  assert.ok(
    sample.calls.every(
      ({ url }) =>
        !decodeURIComponent(url.href).includes(
          sibling.input.desired.environment_id
        )
    )
  );
});

test("only the caller's exact expected phases may account for the entire PR inventory", async () => {
  for (const change of [
    (s) => s.input.deployments.pop(),
    (s) => (s.input.deployments[1].phase = "services"),
    (s) =>
      s.secretNames.add(
        s.input.desired.environment_id + "-runtime-" + "1".repeat(64)
      ),
    (s) => s.secretNames.delete(s.records[1].secretId),
    (s) => s.secretNames.delete(s.input.desired.environment_id + "-database"),
    (s) => s.secretNames.delete(s.input.desired.environment_id + "-settings"),
    (s) => s.world.objects.delete(s.records[0].keys.worker),
    (s) => s.world.objects.delete(s.records[1].key),
    (s) => s.world.putObject(s.prefix + "extra.json", {}),
    (s) => s.world.putObject(s.prefix + "nested/key.json", {}),
    (s) => s.world.putObject(s.prefix + "__outputs__.json", {}),
    (s) => s.records[1].policy.bindings[0].members.push(s.records[0].principal),
    (s) => (s.records[0].secret.labels["alchemy-id"] = "unknown"),
    (s) => s.accounts.delete(s.input.desired.resources.service_accounts.api),
    (s) =>
      (s.accounts.get(
        s.input.desired.resources.service_accounts.worker
      ).disabled = true),
    (s) => s.world.objects.delete(s.accountKeys.worker),
    (s) => s.putLease(s.env),
  ]) {
    const sample = paired();
    change(sample);
    await absent(sample);
  }
});

test("a whole-stage listing must be complete, unambiguous and generation-pinned", async () => {
  for (const edit of [
    (body) => (body.nextPageToken = "more"),
    (body) => body.items.pop(),
    (body) => (body.items[0].generation = "01"),
    (body) => (body.items[0].name = body.items[1].name),
    (body) => (body.items[0].unknown = "extra"),
    (body) => body.items.push(body.items[0]),
    (body) => (body.items[0].name += "/"),
    (body) => (body.items[0].generation = "12345678"),
    (body) => (body.items[0].generation = 2),
    (body) => (body.items[0].name = "__lease__.json"),
  ]) {
    const sample = paired();
    sample.hooks.push(async (url, response) => {
      if (url.searchParams.get("prefix") !== sample.prefix) return;
      const body = await response.json();
      edit(body);
      return Response.json(body);
    });
    await absent(sample);
  }
});

test("a grant, container, account or lease change while reading the next record cancels the observation", async () => {
  for (const change of [
    (s) => s.records[0].policy.bindings[0].members.push(s.records[1].principal),
    (s) => (s.records[0].policy.etag = "BQYHBwM="),
    (s) => (s.records[0].secret.etag = '"K6W/4cDzvZs"'),
    (s) => s.world.secrets.delete(s.records[0].secretId),
    (s) =>
      s.world.putObject(
        s.records[0].keys.api,
        s.world.objects.get(s.records[0].keys.api).body
      ),
    (s) => s.world.putObject(s.records[0].key, s.records[0].row),
    (s) =>
      s.world.putObject(
        s.accountKeys.worker,
        s.world.objects.get(s.accountKeys.worker).body
      ),
    (s) =>
      (s.accounts.get(
        s.input.desired.resources.service_accounts.worker
      ).disabled = true),
    (s) => s.secretNames.add(s.input.desired.environment_id + "-stale"),
    (s) => s.world.putObject(s.prefix + "foreign.json", {}),
    (s) => s.putLease(s.env),
    (s) => s.putLease(s.prefix, "different"),
  ]) {
    for (const locked of [false, true]) {
      const sample = paired();
      if (locked) sample.putLease(sample.prefix);
      let changed = false;
      sample.hooks.push((url) => {
        if (
          !changed &&
          url.href.startsWith(sample.records[1].url + ":getIamPolicy")
        ) {
          changed = true;
          change(sample);
        }
      });
      assert.equal(await (locked ? held : inspect)(sample), undefined);
      assert.ok(changed);
    }
  }
});

for (const [evidence, change] of [
  ["a runtime account generation", (sample) => {
    const key = sample.accountKeys.worker;
    sample.world.putObject(key, sample.world.objects.get(key).body);
  }],
  ["a live account identity", (sample) => {
    const { service_accounts } = sample.input.desired.resources;
    sample.accounts.get(service_accounts.worker).uniqueId =
      sample.accounts.get(service_accounts.api).uniqueId;
  }],
  ["the PR's resource names", (sample) =>
    sample.secretNames.add(sample.input.desired.environment_id + "-stale")],
]) {
  for (const [mode, read] of [["settled", inspect], ["held", held]]) {
    test(mode + " inventory checks " + evidence + " after the reverse pass", async () => {
      const sample = paired();
      if (read === held) sample.putLease(sample.prefix);
      let incoming = false;
      let changed = false;
      sample.hooks.push((url) => {
        if (url.href.startsWith(sample.records[1].url + ":getIamPolicy"))
          incoming = true;
        if (
          incoming && !changed &&
          url.href.startsWith(sample.records[0].url + ":getIamPolicy")
        ) {
          changed = true;
          change(sample);
        }
      });
      const result = await read(sample);
      assert.ok(changed);
      assert.equal(result === undefined, true);
    });
  }
}

test("a lease renewal preserves the same record holder", async () => {
  const sample = paired();
  sample.putLease(sample.prefix);
  sample.hooks.push((url) => {
    if (url.href.startsWith(sample.records[1].url + ":getIamPolicy"))
      sample.putLease(sample.prefix, "record-holder", Date.now() + 120_000);
  });
  assert.deepEqual((await held(sample))?.generations, sample.generations);
});

test("invalid record plans stop before acquiring any authority or reading a provider", async () => {
  for (const deployments of [
    null,
    undefined,
    {},
    [current(), current()],
    [current(), prior],
    [prior, current(), current()],
    [{ ...current(), extra: 1 }],
    [current("typo")],
  ]) {
    const sample = paired();
    sample.input.deployments = deployments;
    assert.equal(await inspect(sample), undefined);
    assert.equal(await held(sample), undefined);
    assert.equal(sample.calls.length, 0);
  }
  const sample = paired();
  const result = inspect(sample);
  sample.input.deployments[1].phase = "empty";
  assert.deepEqual((await result)?.generations, sample.generations);
});
