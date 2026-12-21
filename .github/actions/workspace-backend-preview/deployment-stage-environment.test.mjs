import { test } from "node:test";
import assert from "node:assert/strict";
import {
  heldPreviewRecordStage,
  readPreviewRecordStage,
  readRecordsDuringEnvironmentApply,
} from "./deployment-stage.mjs";
import {
  currentRecord,
  oldRecord,
  recordStageWorld,
} from "./deployment-stage.test-utils.mjs";

const holder = "environment-holder";
const current = (phase = "frontend") => ({ deploymentId: currentRecord, phase });
const prior = { deploymentId: oldRecord, phase: "services" };
const holding = (deployments = [prior, current()], pr = 17) => {
  const sample = recordStageWorld(deployments, pr);
  sample.putLease(sample.env, holder);
  return sample;
};
const during = (sample) => readRecordsDuringEnvironmentApply(sample.input);
const objects = (sample) => structuredClone(Object.fromEntries(sample.world.objects));
const leaseKey = (sample) => sample.env + "__lease__.json";
const isAccountRead = (url) =>
  url.origin === "https://iam.googleapis.com" &&
  /\/serviceAccounts\/[^/]+$/.test(url.pathname);
const isSecretRead = (sample, index) => (url) =>
  url.href === sample.records.at(index).url;

// Run one change the first time a request matches, after its response.
const once = (sample, matches, change, nth = 1) => {
  let seen = 0;
  const state = { changed: false };
  sample.hooks.push((url) => {
    if (state.changed || !matches(url) || ++seen < nth) return;
    state.changed = true;
    change(sample);
  });
  return state;
};

for (const deployments of [
  [current("empty")],
  [current("services")],
  [current()],
  [prior, current("empty")],
  [prior, current("services")],
  [prior, current()],
]) {
  const description = deployments.map(({ phase }) => phase).join(" / ");
  test("reads the settled records while the environment holder applies, with " + description, async () => {
    const sample = holding(deployments);
    const before = objects(sample);
    const result = await during(sample);
    assert.ok(result);
    assert.deepEqual(result.generations, sample.generations);
    assert.deepEqual(result.accounts, sample.accountRows);
    assert.deepEqual(
      result.records.map(({ deploymentId, phase }) => ({ deploymentId, phase })),
      deployments
    );
    for (const [index, record] of result.records.entries()) {
      const source = sample.records[index];
      assert.equal(record.secret.etag, source.secret.etag);
      assert.equal(record.secret.policyEtag, source.policy.etag);
      assert.equal(record.secret.generation, sample.generations[source.row.logicalId]);
      assert.deepEqual(
        record.secret.grants,
        Object.fromEntries(Object.keys(source.grants).map((id) => [id, sample.generations[id]]))
      );
    }
    assert.ok(
      [result, result.accounts, result.generations, result.records, ...result.records,
        ...Object.values(result.accounts)].every(Object.isFrozen)
    );
    // No write of any kind, and the policy reads go to the PR's own secrets.
    assert.deepEqual(objects(sample), before);
    assert.ok(
      sample.calls.every(({ url, init }) =>
        init.method === "GET" && !init.body && !url.href.includes("/versions"))
    );
    assert.ok(
      sample.calls.filter(({ url }) => url.href.includes(":getIamPolicy")).length >= 2 * deployments.length
    );
    // The holder is read before the first stage read and after the last one.
    const stateReads = sample.calls.filter(({ url }) => url.origin === "https://storage.googleapis.com");
    const leaseReads = (call) => decodeURIComponent(call.url.href).includes(leaseKey(sample));
    assert.ok(leaseReads(stateReads[0]));
    assert.ok(leaseReads(stateReads.at(-1)));
    // The same answer as the idle reader once the apply releases the stage.
    sample.world.objects.delete(leaseKey(sample));
    assert.deepEqual(await readPreviewRecordStage(sample.input), result);
  });
}

test("both existing readers refuse a held environment stack", async () => {
  const sample = holding();
  assert.equal(await readPreviewRecordStage(sample.input), undefined);
  assert.equal(await heldPreviewRecordStage(sample.input), undefined);
  sample.putLease(sample.prefix);
  assert.equal(await heldPreviewRecordStage(sample.input), undefined);
  assert.equal(await readPreviewRecordStage(sample.input), undefined);
});

test("an idle, expired or migrated environment lease is never a held one", async () => {
  for (const change of [
    (s) => s.world.objects.delete(leaseKey(s)),
    (s) => s.putLease(s.env, holder, Date.now() - 1),
    (s) => s.putLease(s.env, "migrated:dynamodb"),
    (s) => s.world.putObject(leaseKey(s), { token: holder }),
    (s) => s.world.putObject(leaseKey(s), []),
  ]) {
    const sample = holding();
    change(sample);
    assert.equal(await during(sample), undefined);
    assert.ok(sample.calls.length > 0);
  }
});

test("the record stack must stay idle while the environment applies", async () => {
  for (const change of [
    (s) => s.putLease(s.prefix),
    (s) => s.putLease(s.prefix, holder),
    (s) => s.putLease(s.prefix, "record-holder", Date.now() - 1),
  ]) {
    const sample = holding();
    change(sample);
    assert.equal(await during(sample), undefined);
  }
});

test("a lost, expired or replaced environment holder anywhere in the observation cancels it", async () => {
  const losses = [
    (s) => s.world.objects.delete(leaseKey(s)),
    (s) => s.putLease(s.env, holder, Date.now() - 1),
    (s) => s.putLease(s.env, "next-holder"),
  ];
  const moments = [
    ["during the first account pass", isAccountRead, 1],
    ["between the account passes", (url) => url.href.includes(":getIamPolicy"), 1],
    ["during the second account pass", isAccountRead, 3],
  ];
  for (const deployments of [[current()], [prior, current()]]) {
    const secrets = new Set(holding(deployments).records.map(({ url }) => url));
    const isAnySecretRead = (url) => secrets.has(url.href);
    const readback = ["during the secret readback", isAnySecretRead, deployments.length + 1];
    for (const [name, matches, nth] of [...moments, readback]) {
      for (const loss of losses) {
        const sample = holding(deployments);
        const state = once(sample, matches, loss, nth);
        assert.equal(await during(sample), undefined, name);
        assert.ok(state.changed, name);
      }
    }
  }
});

test("each account pass must see the holder captured before the stage, not just a steady one", async () => {
  for (const deployments of [[current()], [prior, current()]]) {
    const sample = holding(deployments);
    // Another holder for the whole first pass, then the original one again.
    once(sample, (url) => url.searchParams.get("prefix") === sample.prefix, (s) => s.putLease(s.env, "next-holder"));
    once(sample, isSecretRead(sample, 0), (s) => s.putLease(s.env, holder));
    assert.equal(await during(sample), undefined);
  }
});

test("the same holder may renew the environment lease at any point", async () => {
  for (const [matches, nth] of [
    [isAccountRead, 1],
    [(url) => url.href.includes(":getIamPolicy"), 1],
    [isAccountRead, 3],
  ]) {
    const sample = holding();
    const state = once(sample, matches, (s) => s.putLease(s.env, holder, Date.now() + 120_000), nth);
    assert.deepEqual((await during(sample))?.generations, sample.generations);
    assert.ok(state.changed);
  }
});

test("state, identity, secret, reader and edge drift between the account passes cancels the observation", async () => {
  const rewrite = (s, key) => s.world.putObject(key, s.world.objects.get(key).body);
  for (const change of [
    (s) => rewrite(s, s.accountKeys.worker),
    (s) => rewrite(s, s.records[0].key),
    (s) => rewrite(s, s.records[0].keys.api),
    (s) => (s.accounts.get(s.input.desired.resources.service_accounts.api).disabled = true),
    (s) => (s.accounts.get(s.input.desired.resources.service_accounts.api).uniqueId = "100000000000000000099"),
    (s) => s.accounts.delete(s.input.desired.resources.service_accounts.worker),
    (s) => (s.records[0].secret.etag = '"K6W/4cDzvZs"'),
    (s) => s.world.secrets.delete(s.records[0].secretId),
    (s) => (s.records[0].secret.labels["alchemy-id"] = "unknown"),
    (s) => s.records[0].policy.bindings[0].members.push(s.records[1].principal),
    (s) => (s.records[0].policy.etag = "BQYHBwM="),
    (s) => s.world.objects.delete(s.records[0].keys.worker),
    (s) => {
      const row = structuredClone(s.world.objects.get(s.records[1].key).body);
      row.downstream.pop();
      s.world.putObject(s.records[1].key, row);
    },
    (s) => {
      const row = structuredClone(s.world.objects.get(s.accountKeys.api).body);
      row.bindings = [{ role: "roles/owner" }];
      s.world.putObject(s.accountKeys.api, row);
    },
    (s) => s.world.putObject(s.prefix + "foreign.json", {}),
    (s) => s.secretNames.add(s.input.desired.environment_id + "-stale"),
  ]) {
    const sample = holding();
    const state = once(sample, isSecretRead(sample, -1), change);
    assert.equal(await during(sample), undefined, String(change));
    assert.ok(state.changed);
  }
});

test("a drifted stage is refused from the start", async () => {
  for (const change of [
    (s) => s.input.deployments.pop(),
    (s) => (s.input.deployments[1].phase = "services"),
    (s) => s.world.objects.delete(s.accountKeys.api),
    (s) => s.world.putObject(s.prefix + "__outputs__.json", {}),
    (s) => s.records[1].policy.bindings[0].members.pop(),
    (s) => s.secretNames.delete(s.input.desired.environment_id + "-database"),
    (s) => s.secretNames.delete(s.input.desired.environment_id + "-settings"),
  ]) {
    const sample = holding();
    change(sample);
    assert.equal(await during(sample), undefined);
  }
});

test("a sibling PR's leases, rows and grants never contribute or interfere", async () => {
  const sample = holding();
  const sibling = recordStageWorld([current()], 18);
  sibling.putLease(sibling.env, holder);
  sibling.putLease(sibling.prefix, holder);
  for (const [name, row] of sibling.world.objects) sample.world.objects.set(name, row);
  for (const [id, account] of sibling.accounts) sample.accounts.set(id, account);
  for (const id of sibling.secretNames) sample.secretNames.add(id);
  const result = await during(sample);
  assert.deepEqual(result?.generations, sample.generations);
  assert.ok(
    sample.calls.every(
      ({ url }) => !decodeURIComponent(url.href).includes(sibling.input.desired.environment_id)
    )
  );
  // Only this PR's environment lease counts.
  sample.world.objects.delete(leaseKey(sample));
  assert.equal(await during(sample), undefined);
});

test("refuses any input beyond the strict record-stage fields before a provider read", async () => {
  for (const extra of [
    { mode: "environment" },
    { holder },
    { now: () => 0 },
    { stack: "DeskohubWorkspacePreviewEnvironment" },
    { prefix: "DeskohubWorkspacePreviewEnvironment/" },
    { accounts: {} },
    { grants: {} },
    { stateKeys: [] },
  ]) {
    const sample = holding();
    assert.equal(await during({ input: { ...sample.input, ...extra } }), undefined);
    assert.equal(sample.calls.length, 0);
  }
  for (const deployments of [null, {}, [current(), current()], [current("typo")]]) {
    const sample = holding();
    sample.input.deployments = deployments;
    assert.equal(await during(sample), undefined);
    assert.equal(sample.calls.length, 0);
  }
  const sample = holding();
  const { request, ...partial } = sample.input;
  assert.equal(await during({ input: partial }), undefined);
  assert.equal(await during({ input: Object.create(sample.input) }), undefined);
  assert.equal(await readRecordsDuringEnvironmentApply(undefined), undefined);
  assert.equal(sample.calls.length, 0);
  void request;
});
