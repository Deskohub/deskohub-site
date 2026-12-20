import assert from "node:assert/strict";
import { test } from "node:test";
import { previewFrontendPrincipal } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { readRetiringRecordMarkers } from "./retiring-record-markers.mjs";
import { retiringRecordWorld } from "./retiring-record-markers.test-utils.mjs";

const steps = ["frontend", "services", "container"];
const ready = async (remove, options) => {
  const sample = await retiringRecordWorld({ remove, ...options });
  sample.hold();
  sample.mark();
  return sample;
};
const read = (sample, edit = (input) => input) => readRetiringRecordMarkers(edit(sample.reading()));
const answerOf = (sample) =>
  Object.fromEntries(Object.entries(sample.expected()).map(([id, { generation, body }]) =>
    [id, { generation, digest: evidenceDigest(body) }]));

for (const remove of steps) {
  test(`the ${remove} step's markers read back with their generation and digest`, async () => {
    const sample = await ready(remove);
    sample.calls.length = 0;
    const answer = await read(sample);
    assert.deepEqual(answer, answerOf(sample));
    assert.deepEqual(Object.keys(answer), sample.retiredIds);
    assert.ok(Object.isFrozen(answer));
    assert.ok(Object.values(answer).every(Object.isFrozen));
    for (const [id, { generation }] of Object.entries(answer)) {
      const prior = remove === "container" ? sample.evidence.generation : sample.evidence.grants[id];
      assert.notEqual(generation, prior);
    }
    const stage = `${sample.desired.environment_id}`;
    const storage = "https://storage.googleapis.com/storage/v1/b/deskohub-workspace-sandbox-preview-environments-state/o";
    for (const { target, init } of sample.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      const url = new URL(target);
      if (url.origin === "https://storage.googleapis.com") {
        const name = url.pathname === "/storage/v1/b/deskohub-workspace-sandbox-preview-environments-state/o"
          ? url.searchParams.get("prefix")
          : decodeURIComponent(url.pathname.slice(new URL(storage).pathname.length + 1));
        assert.ok(name.startsWith(`DeskohubWorkspacePreviewRecord/${stage}/`), target);
      } else {
        assert.ok(target === sample.url || target === `${sample.url}:getIamPolicy?options.requestedPolicyVersion=3`, target);
      }
    }
    const targets = sample.calls.map(({ target }) => target);
    assert.ok(targets.includes(sample.url));
    assert.ok(targets.includes(`${sample.url}:getIamPolicy?options.requestedPolicyVersion=3`));
    assert.ok(targets.includes(`${storage}?prefix=${encodeURIComponent(`DeskohubWorkspacePreviewRecord/${stage}/__lease__.json`)}&maxResults=10&fields=items%28name%2Cgeneration%29%2CnextPageToken`));
    assert.ok(!targets.some((target) => /versions|:access|DeskohubWorkspacePreviewEnvironment|-database/.test(target)));
  });

  test(`the ${remove} step reads nothing as marked before Alchemy marks it`, async () => {
    const sample = await retiringRecordWorld({ remove });
    sample.hold();
    assert.equal(await read(sample), undefined);
    sample.dropEdges();
    assert.equal(await read(sample), undefined);
    sample.markRetired();
    assert.deepEqual(await read(sample), answerOf(sample));
  });

  test(`the ${remove} step needs the same held record lease throughout`, async () => {
    for (const setup of [
      (x) => x.world.objects.delete(x.lease),
      (x) => x.world.putObject(x.lease, { token: "held", expiresAt: Date.now() - 1 }),
      (x) => x.hooks.push((target) => { if (target.includes(":getIamPolicy")) x.hold("replacement"); }),
      (x) => x.hooks.push((target) => { if (target.includes(":getIamPolicy")) x.world.objects.delete(x.lease); }),
    ]) {
      const sample = await ready(remove);
      setup(sample);
      assert.equal(await read(sample), undefined, String(setup));
    }
    const renewed = await ready(remove);
    renewed.hooks.push((target) => { if (target.includes(":getIamPolicy")) renewed.hold("held"); });
    assert.deepEqual(await read(renewed), answerOf(renewed));
  });

  test(`a ${remove} marker or retained row that drifts is doubt`, async () => {
    const retired = (x, edit) => x.retiredKeys.forEach((key) => x.rewrite(key, edit));
    for (const edit of [
      (x) => retired(x, (row) => { row.status = "created"; }),
      (x) => retired(x, (row) => { row.status = "updating"; }),
      (x) => retired(x, (row) => { row.adopting = true; }),
      (x) => retired(x, (row) => { row.adoptionBlocked = "migrated-fqn"; }),
      (x) => retired(x, (row) => { row.propsIncomplete = true; }),
      (x) => retired(x, (row) => { row.old = { props: row.props, attr: row.attr, bindings: [] }; }),
      (x) => retired(x, (row) => { row.bindings = [{ sid: "foreign" }]; }),
      (x) => retired(x, (row) => { delete row.bindings; }),
      (x) => retired(x, (row) => { row.downstream = ["PreviewRecordForeign"]; }),
      (x) => retired(x, (row) => { row.removalPolicy = "retain"; }),
      (x) => retired(x, (row) => { delete row.removalPolicy; }),
      (x) => retired(x, (row) => { row.logicalId += "x"; }),
      (x) => retired(x, (row) => { row.fqn = `ns/${row.fqn}`; }),
      (x) => retired(x, (row) => { row.namespace = { id: "ns" }; }),
      (x) => retired(x, (row) => { row.providerMode = "local"; }),
      (x) => retired(x, (row) => { row.resourceType = "GCP.IAM.Binding"; }),
      (x) => retired(x, (row) => { row.extra = true; }),
      (x) => retired(x, (row) => { row.props = { ...row.props, member: "allUsers" }; }),
      (x) => retired(x, (row) => { row.attr = { ...row.attr, role: "roles/owner" }; }),
      (x) => retired(x, (row) => { row.attr = { ...row.attr, etag: "moved" }; }),
      (x) => retired(x, (row) => { row.props = { ...row.props, extra: 1 }; }),
      (x) => retired(x, (row) => { delete row.attr; }),
      (x) => x.world.objects.delete(x.retiredKeys[0]),
      (x) => x.rewrite(x.key, (row) => { row.downstream.push("PreviewRecordForeign"); }),
      (x) => x.rewrite(x.key, (row) => { row.bindings = [{ sid: "foreign" }]; }),
      (x) => x.rewrite(x.key, (row) => { row.attr.createTime = "2026-01-03T00:00:00Z"; }),
      (x) => x.hooks.push((target) => { if (target.includes(":getIamPolicy")) retired(x, (row) => { row.instanceId = "moved"; }); }),
      (x) => x.hooks.push((target) => { if (target.includes(":getIamPolicy")) x.world.putObject(x.key, x.rowAt(x.key)); }),
    ]) {
      const sample = await ready(remove);
      edit(sample);
      assert.equal(await read(sample), undefined, String(edit));
    }
  });

  test(`the ${remove} step's live secret and policy must still match the evidence before it`, async () => {
    for (const edit of [
      (x) => { x.policy.etag = "BwYHCAkL"; },
      (x) => { x.policy.version = 0; },
      (x) => { x.policy.auditConfigs = []; },
      (x) => { x.policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["allUsers"] }]; },
      (x) => { if (x.policy.bindings) x.policy.bindings[0].members.pop(); else x.policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: [x.principal] }]; },
      (x) => { x.secret.etag = '"17a1b2c3d4e5f6"'; },
      (x) => { x.secret.createTime = "2026-01-03T00:00:00Z"; },
      (x) => { x.secret.labels["alchemy-stage"] = "pr-18"; },
      (x) => { x.secret.labels["alchemy-id"] = "previewenvironmentdatabasesecret"; },
      (x) => { x.world.secrets.clear(); },
      (x) => x.hooks.push((target) => { if (target === x.url) x.policy.etag = "BwYHCAkL"; }),
    ]) {
      const sample = await ready(remove);
      edit(sample);
      assert.equal(await read(sample), undefined, String(edit));
    }
  });

  test(`a substituted ${remove} identity, step or prior evidence is doubt`, async () => {
    const other = await retiringRecordWorld({ remove, pr: 18 });
    for (const edit of [
      (input) => ({ ...input, deploymentId: "dpl_syntheticSibling17" }),
      (input) => ({ ...input, desired: other.desired }),
      (input) => ({ ...input, remove: steps.find((step) => step !== remove) }),
      (input) => ({ ...input, remove: "everything" }),
      (input) => ({ ...input, secret: { ...input.secret, generation: "01" } }),
      (input) => ({ ...input, secret: { ...input.secret, etag: '"17a1b2c3d4e5f6"' } }),
      (input) => ({ ...input, secret: { ...input.secret, createTime: "2026-01-03T00:00:00Z" } }),
      (input) => ({ ...input, secret: { ...input.secret, policyEtag: "BwYHCAkL" } }),
      (input) => ({ ...input, secret: { ...input.secret, policyEtag: "" } }),
      (input) => ({ ...input, secret: { ...input.secret, grants: { ...input.secret.grants, PreviewRecordForeign: "5" } } }),
      (input) => ({ ...input, secret: { ...input.secret, extra: true } }),
      (input) => { const { grants, ...rest } = input.secret; return { ...input, secret: rest }; },
      (input) => ({ ...input, secret: new Proxy(input.secret, {}) }),
      (input) => ({ ...input, secret: { ...input.secret, grants: new Proxy(input.secret.grants, {}) } }),
      (input) => new Proxy(input, {}),
      (input) => ({ ...input, extra: true }),
      (input) => ({ ...input, accessToken: "" }),
      (input) => ({ ...input, request: undefined }),
      (input) => Object.defineProperty({ ...input }, "remove", { get: () => remove, enumerable: true }),
    ]) {
      const sample = await ready(remove);
      assert.equal(await read(sample, edit), undefined, String(edit));
    }
  });

  test(`a ${remove} reading takes its whole input before the first request`, async () => {
    const sample = await ready(remove);
    const input = sample.reading();
    input.secret = structuredClone(input.secret);
    const pending = readRetiringRecordMarkers(input);
    input.deploymentId = "dpl_syntheticSibling17";
    input.remove = "frontend";
    input.secret.etag = '"17a1b2c3d4e5f6"';
    input.secret.grants.PreviewRecordForeign = "5";
    assert.deepEqual(await pending, answerOf(sample));
  });

  test(`a failing ${remove} transport reads as doubt without throwing`, async () => {
    const sample = await ready(remove);
    assert.equal(await read(sample, (input) => ({ ...input, request: async () => { throw new Error("down"); } })), undefined);
    assert.equal(await read(sample, (input) => ({ ...input, request: async () => Response.json({}, { status: 500 }) })), undefined);
  });
}

test("a frontend step accepts no other reader marked beside the frontend grant", async () => {
  for (const reader of ["api", "worker"]) {
    const sample = await ready("frontend");
    sample.rewrite(sample.keys[reader], (row) => { row.status = "deleting"; });
    assert.equal(await read(sample), undefined, reader);
  }
  const replaced = await ready("frontend");
  replaced.rewrite(replaced.keys.frontend, (row) => {
    row.props.member = previewFrontendPrincipal("dpl_syntheticReplacement");
    row.attr.member = row.props.member;
  });
  assert.equal(await read(replaced), undefined);
});

test("a services step needs the frontend grant gone and the secret marked by neither step", async () => {
  const sample = await ready("services");
  sample.world.putObject(sample.lease.replace("__lease__", sample.names.logicalIds.frontend), {});
  assert.equal(await read(sample), undefined);
  const secret = await ready("services");
  secret.rewrite(secret.key, (row) => { row.status = "deleting"; });
  assert.equal(await read(secret), undefined);
});

test("a container step needs every reader key absent", async () => {
  for (const reader of ["api", "worker", "frontend"]) {
    const sample = await ready("container");
    sample.world.putObject(sample.lease.replace("__lease__", sample.names.logicalIds[reader]), { status: "deleting" });
    assert.equal(await read(sample), undefined, reader);
  }
});

test("every marker must change generation even when the new number is smaller", async () => {
  for (const remove of steps) {
    const sample = await ready(remove);
    for (const id of sample.retiredIds) {
      const { generation } = sample.expected()[id];
      const withPrior = (prior) => read(sample, (input) => ({
        ...input,
        secret: remove === "container"
          ? { ...sample.evidence, generation: prior }
          : { ...sample.evidence, grants: { ...sample.evidence.grants, [id]: prior } },
      }));
      assert.equal(await withPrior(generation), undefined, id);
      assert.deepEqual(await withPrior(String(BigInt(generation) + 1n)), answerOf(sample), id);
    }
  }
});

test("a rewritten parent can keep its identity at a numerically smaller generation", async () => {
  for (const remove of ["frontend", "services"]) {
    const sample = await ready(remove);
    const { generation } = sample.world.objects.get(sample.key);
    const withParent = (prior) => read(sample, (input) => ({
      ...input, secret: { ...sample.evidence, generation: prior },
    }));
    assert.equal(await withParent(generation), undefined, remove);
    assert.deepEqual(await withParent(String(BigInt(generation) + 1n)), answerOf(sample), remove);
  }
});
