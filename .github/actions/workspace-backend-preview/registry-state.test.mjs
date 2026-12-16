import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewRegistryLogicalId,
  previewRegistryProps,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewStateKey } from "./preview-state.mjs";
import {
  observePreviewRegistryState,
  previewRegistryLeaseKey,
  previewRegistryStagePrefix,
  previewRegistryStateKey,
  previewRegistryStateReasons,
} from "./registry-state.mjs";
import { previewRegistryRow } from "./registry-state.test-utils.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const registryStack = "DeskohubWorkspacePreviewRegistry";
const servicesStack = "DeskohubWorkspacePreviewEnvironment";
const created = "2026-12-01T10:00:00.123456Z";
const clock = 1_000_000;
const now = () => clock;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

/** Sandbox state by exact key, with a request log and a queue of hooks, one run after each answer. */
const sandbox = () => {
  const objects = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const put = (key, body) => objects.set(key, { generation: String(++generation), body });
  const handle = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (url.origin !== "https://storage.googleapis.com") return Response.json({}, { status: 400 });
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if ((listing ?? media)?.[1] !== bucket) {
      return Response.json({ error: { code: 404, message: "No bucket" } }, { status: 404 });
    }
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      const max = Number(url.searchParams.get("maxResults"));
      const matching = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, { generation }]) => ({ name, generation }));
      const body = {};
      if (matching.length) body.items = matching.slice(0, max);
      if (matching.length > max) body.nextPageToken = "stub-page-token";
      return Response.json(body);
    }
    const object = objects.get(decodeURIComponent(media[2]));
    if (!object || object.generation !== url.searchParams.get("generation")) {
      return Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
    }
    return typeof object.body === "string"
      ? new Response(object.body, { status: 200 })
      : Response.json(structuredClone(object.body));
  };
  const request = async (input, options = {}) => {
    calls.push({ url: new URL(input), options });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    const response = handle(url, options);
    // Each answer runs at most one hook, in order.
    hooks.shift()?.(url, options);
    return response;
  };
  return { objects, calls, hooks, put, request };
};

const observe = (world, desired, extra = {}) =>
  observePreviewRegistryState({ desired, accessToken, request: world.request, now, ...extra });

const rowKeyOf = (desired) => previewRegistryStateKey(desired.environment_id);
const leaseKeyOf = (desired) => previewRegistryLeaseKey(desired.environment_id);

const deployed = (pr = 17, edit) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  const row = previewRegistryRow(desired, created);
  edit?.(row, desired);
  world.put(rowKeyOf(desired), row);
  return { world, desired };
};

const presentOf = (world, desired) => ({
  state: "present",
  value: { generation: world.objects.get(rowKeyOf(desired)).generation, created },
});

describe("previewRegistryStateKey", () => {
  test("names the repository row and lease in the registry stack's own stage folder", () => {
    const { environment_id: stage } = desiredFor(17);
    assert.equal(previewRegistryStagePrefix(stage), `${registryStack}/${stage}/`);
    assert.equal(previewRegistryStateKey(stage), `${registryStack}/${stage}/${previewRegistryLogicalId}.json`);
    assert.equal(previewRegistryLeaseKey(stage), `${registryStack}/${stage}/__lease__.json`);
  });
});

describe("observePreviewRegistryState", () => {
  test("reads an empty stage as absent after two complete listings, without writing", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    assert.deepEqual(await observe(world, desired), { state: "absent" });
    assert.equal(world.calls.length, 2);
    for (const { url, options } of world.calls) {
      assert.equal(url.pathname, `/storage/v1/b/${bucket}/o`);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        prefix: `${registryStack}/${desired.environment_id}/`,
        maxResults: "10",
        fields: "items(name,generation),nextPageToken",
      });
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
    }
  });

  test("ignores the services stack, sibling stages and other stacks", async () => {
    const world = sandbox();
    const desired = desiredFor(12);
    const sibling = desiredFor(123);
    assert.ok(sibling.environment_id.startsWith(desired.environment_id));
    world.put(previewStateKey(desired.environment_id, "__lease__"), { token: "stub", expiresAt: clock + 1 });
    world.put(`${servicesStack}/${desired.environment_id}/${previewRegistryLogicalId}.json`, previewRegistryRow(desired, created));
    world.put(rowKeyOf(sibling), previewRegistryRow(sibling, created));
    world.put(leaseKeyOf(sibling), { token: "stub", expiresAt: clock + 1 });
    world.put(`${registryStack}/${desired.environment_id}`, {});
    world.put(`${registryStack}Other/${desired.environment_id}/${previewRegistryLogicalId}.json`, {});
    assert.deepEqual(await observe(world, desired), { state: "absent" });
    // The sibling is busy in its own stage, and that never reaches PR 12.
    assert.deepEqual(await observe(world, sibling), { state: "unknown", reason: "state-busy" });
  });

  test("reads the exact settled row as present with its generation and creation time", async () => {
    const { world, desired } = deployed();
    assert.deepEqual(await observe(world, desired), presentOf(world, desired));
    const generation = world.objects.get(rowKeyOf(desired)).generation;
    assert.deepEqual(
      world.calls.map(({ url }) => [url.pathname, url.searchParams.get("generation")]),
      [
        [`/storage/v1/b/${bucket}/o`, null],
        [`/storage/v1/b/${bucket}/o/${encodeURIComponent(rowKeyOf(desired))}`, generation],
        [`/storage/v1/b/${bucket}/o`, null],
      ]
    );
    assert.ok(world.calls.every(({ options }) => options.method === "GET" && options.body === undefined));
  });

  test("accepts a lapsed lease pinned to its listed generation", async () => {
    for (const expiresAt of [clock, clock - 1, 0]) {
      const { world, desired } = deployed();
      world.put(leaseKeyOf(desired), { token: "stub-token", expiresAt });
      assert.deepEqual(await observe(world, desired), presentOf(world, desired), String(expiresAt));
      const leaseRead = world.calls.find(({ url }) => url.pathname.endsWith(encodeURIComponent(leaseKeyOf(desired))));
      assert.equal(leaseRead.url.searchParams.get("generation"), world.objects.get(leaseKeyOf(desired)).generation);
    }
  });

  test("refuses active, migrated and malformed leases", async () => {
    for (const [lease, reason] of [
      [{ token: "stub-token", expiresAt: clock + 1 }, "state-busy"],
      [{ token: "migrated:dynamodb", expiresAt: 0 }, "state-unreadable"],
      [{ token: "", expiresAt: 0 }, "state-malformed"],
      [{ token: "stub-token" }, "state-malformed"],
      [{ token: "stub-token", expiresAt: "0" }, "state-malformed"],
      [[], "state-malformed"],
      ["not json", "state-unreadable"],
    ]) {
      const { world, desired } = deployed();
      world.put(leaseKeyOf(desired), lease);
      assert.deepEqual(await observe(world, desired), { state: "unknown", reason }, JSON.stringify(lease));
    }
  });

  test("refuses a lease that is no longer idle by the end of the reads", async () => {
    const { world, desired } = deployed();
    world.put(leaseKeyOf(desired), { token: "stub-token", expiresAt: clock + 5 });
    // Idle at the first check, held by the second: the lease is judged twice.
    let time = clock + 20;
    const ticking = () => (time -= 10);
    assert.deepEqual(await observe(world, desired, { now: ticking }), { state: "unknown", reason: "state-busy" });
  });

  test("never reads a lease without the row as empty", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.put(leaseKeyOf(desired), { token: "stub-token", expiresAt: 0 });
    assert.deepEqual(await observe(world, desired), { state: "unknown", reason: "state-missing" });
  });

  test("refuses any unrelated key in the stage", async () => {
    for (const leaf of [
      "__stack_output__.json",
      "PreviewImageRepositoryReader.json",
      "Other.json",
      "nested/PreviewImageRepository.json",
      `${previewRegistryLogicalId}.json.bak`,
      "",
    ]) {
      for (const withRow of [true, false]) {
        const { world, desired } = withRow ? deployed() : { world: sandbox(), desired: desiredFor(17) };
        world.put(`${previewRegistryStagePrefix(desired.environment_id)}${leaf}`, {});
        assert.deepEqual(await observe(world, desired), { state: "unknown", reason: "state-unrelated" }, leaf);
      }
    }
  });

  test("refuses partial, out-of-scope and malformed listings", async () => {
    const desired = desiredFor(17);
    const prefix = previewRegistryStagePrefix(desired.environment_id);
    const rowKey = rowKeyOf(desired);
    for (const body of [
      { items: [{ name: rowKey, generation: "101" }], nextPageToken: "stub-page-token" },
      { nextPageToken: "stub-page-token" },
      { items: [{ name: `${servicesStack}/${desired.environment_id}/x.json`, generation: "101" }] },
      { items: [{ name: rowKey, generation: "0" }] },
      { items: [{ name: rowKey, generation: "01" }] },
      { items: [{ name: rowKey }] },
      { items: [{ name: rowKey, generation: "101" }, { name: rowKey, generation: "101" }] },
      { items: [{ generation: "101" }] },
      { items: [null] },
      { items: {} },
      [],
      null,
    ]) {
      const request = async () => Response.json(body);
      assert.deepEqual(
        await observePreviewRegistryState({ desired, accessToken, request, now }),
        { state: "unknown", reason: "state-unreadable" },
        JSON.stringify(body)
      );
    }
    // More objects than one page returns are never trusted.
    const world = sandbox();
    for (let index = 0; index < 11; index += 1) world.put(`${prefix}Extra${index}.json`, {});
    assert.deepEqual(await observe(world, desired), { state: "unknown", reason: "state-unreadable" });
  });

  test("refuses state that moves across the reads", async () => {
    const cases = {
      "row appears in an empty stage": (world, desired) =>
        world.hooks.push(() => world.put(rowKeyOf(desired), previewRegistryRow(desired, created))),
      "lease appears after the first listing": (world, desired) =>
        world.hooks.push(() => world.put(leaseKeyOf(desired), { token: "stub-token", expiresAt: 0 })),
      "row rewritten after its read": (world, desired) =>
        world.hooks.push(() => {}, () => world.put(rowKeyOf(desired), previewRegistryRow(desired, created))),
      "row rewritten before its read": (world, desired) =>
        world.hooks.push(() => world.put(rowKeyOf(desired), previewRegistryRow(desired, created))),
      "row deleted after its read": (world, desired) =>
        world.hooks.push(() => {}, () => world.objects.delete(rowKeyOf(desired))),
    };
    for (const [name, arm] of Object.entries(cases)) {
      const empty = name.includes("empty");
      const { world, desired } = empty ? { world: sandbox(), desired: desiredFor(17) } : deployed();
      arm(world, desired);
      assert.deepEqual(await observe(world, desired), { state: "unknown", reason: "state-changing" }, name);
    }
  });

  test("accepts every settled status and optional field the provider may omit", async () => {
    const edits = {
      "updated status": (row) => (row.status = "updated"),
      "no kind": (row) => delete row.kind,
      "null namespace": (row) => (row.namespace = null),
      "live provider mode": (row) => (row.providerMode = "live"),
      "destroy removal policy": (row) => (row.removalPolicy = "destroy"),
      "no downstream or bindings": (row) => {
        delete row.downstream;
        delete row.bindings;
      },
      "no registry URI": (row) => delete row.attr.registryUri,
      "no size": (row) => delete row.attr.sizeBytes,
      "any size": (row) => (row.attr.sizeBytes = "123456789012"),
      "no update time": (row) => delete row.attr.updateTime,
      "later update time": (row) => (row.attr.updateTime = "2026-12-02T10:00:00Z"),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const { world, desired } = deployed(17, edit);
      assert.deepEqual(await observe(world, desired), presentOf(world, desired), name);
    }
    for (const time of ["2026-12-01T10:00:00Z", "2026-12-01T10:00:00.1Z", "2026-12-01T10:00:00.123456789Z"]) {
      const world = sandbox();
      const desired = desiredFor(17);
      world.put(rowKeyOf(desired), previewRegistryRow(desired, time));
      const result = await observe(world, desired);
      assert.equal(result.state, "present", time);
      assert.equal(result.value.created, time);
    }
  });

  const refusals = {
    "state-interrupted": {
      creating: (row) => (row.status = "creating"),
      updating: (row) => (row.status = "updating"),
      deleting: (row) => (row.status = "deleting"),
      replacing: (row) => (row.status = "replacing"),
      replaced: (row) => (row.status = "replaced"),
    },
    "state-adopted": {
      adopting: (row) => (row.adopting = true),
      "adoption blocked": (row) => (row.adoptionBlocked = "migrated-fqn"),
    },
    "state-malformed": {
      "unknown status": (row) => (row.status = "stub"),
      "action kind": (row) => (row.kind = "action"),
      "props incomplete": (row) => (row.propsIncomplete = true),
      "stray old": (row) => (row.old = {}),
      "no instance": (row) => delete row.instanceId,
      "no provider version": (row) => delete row.providerVersion,
      "stray attr key": (row) => (row.attr.cleanupPolicies = {}),
      "alchemy label kept": (row) => (row.attr.labels["alchemy-stack"] = "deskohubworkspacepreviewregistry"),
      "labels not an object": (row) => (row.attr.labels = []),
      "immutable tags missing": (row) => delete row.attr.immutableTags,
      "dry run missing": (row) => delete row.attr.cleanupPolicyDryRun,
      "no create time": (row) => delete row.attr.createTime,
      "local create time": (row) => (row.attr.createTime = "2026-12-01T10:00:00+01:00"),
      "impossible create time": (row) => (row.attr.createTime = "2026-02-30T10:00:00Z"),
      "numeric create time": (row) => (row.attr.createTime = 1_764_583_200),
      "bad update time": (row) => (row.attr.updateTime = "yesterday"),
      "numeric size": (row) => (row.attr.sizeBytes = 0),
      "negative size": (row) => (row.attr.sizeBytes = "-1"),
      "numeric description": (row) => (row.attr.description = 1),
    },
    "state-foreign": {
      "other resource type": (row) => (row.resourceType = "GCP.ArtifactRegistry.RepositoriesRule"),
      "other logical id": (row) => (row.logicalId = "Other"),
      "nested fqn": (row) => (row.fqn = `Group/${previewRegistryLogicalId}`),
      namespace: (row) => (row.namespace = { id: "Group" }),
      "local provider mode": (row) => (row.providerMode = "local"),
      "retained removal policy": (row) => (row.removalPolicy = "retain"),
      binding: (row) => (row.bindings = [{ sid: "stub" }]),
      downstream: (row) => (row.downstream = ["Other"]),
      "props for another PR": (row) =>
        (row.props = previewRegistryProps({ repositoryId, prNumber: 18 })),
      "props with description": (row) => (row.props.description = "stub"),
      "props with mutable tags": (row) => (row.props.dockerConfig.immutableTags = false),
      "props with cleanup policy": (row) => (row.props.cleanupPolicies = {}),
      "props without labels": (row) => delete row.props.labels,
      "props missing": (row) => delete row.props,
      "attr missing": (row) => delete row.attr,
      "attr name": (row) => (row.attr.name = row.attr.name.replace("-17-", "-18-")),
      "attr repository id": (row) => (row.attr.repositoryId = "stub-images"),
      "attr project": (row) => (row.attr.project = "stub-project"),
      "attr location": (row) => (row.attr.location = "europe-west4"),
      "attr format": (row) => (row.attr.format = "NPM"),
      "attr mode": (row) => (row.attr.mode = "REMOTE_REPOSITORY"),
      "attr kms key": (row) => (row.attr.kmsKeyName = "projects/stub/locations/europe-west1/keyRings/k/cryptoKeys/c"),
      "attr registry URI": (row) => (row.attr.registryUri = "europe-west1-docker.pkg.dev/stub/stub-images"),
    },
    "state-drifted": {
      "label changed": (row) => (row.attr.labels["deskohub-preview-pr"] = "18"),
      "label added": (row) => (row.attr.labels.stub = "stub"),
      "label removed": (row) => delete row.attr.labels["deskohub-preview-pr"],
      "mutable tags": (row) => (row.attr.immutableTags = false),
      "cleanup dry run": (row) => (row.attr.cleanupPolicyDryRun = true),
      description: (row) => (row.attr.description = "stub"),
    },
  };
  for (const [reason, edits] of Object.entries(refusals)) {
    test(`reads rows as ${reason}`, async () => {
      for (const [name, edit] of Object.entries(edits)) {
        const { world, desired } = deployed(17, edit);
        assert.deepEqual(await observe(world, desired), { state: "unknown", reason }, name);
      }
    });
  }

  test("refuses unreadable and non-object rows", async () => {
    for (const [body, reason] of [
      ["not json", "state-unreadable"],
      [[], "state-malformed"],
      [null, "state-malformed"],
    ]) {
      const world = sandbox();
      const desired = desiredFor(17);
      world.put(rowKeyOf(desired), body);
      assert.deepEqual(await observe(world, desired), { state: "unknown", reason }, JSON.stringify(body));
    }
  });

  test("reads failed transport as unreadable and never throws", async () => {
    const desired = desiredFor(17);
    for (const answer of [
      () => {
        throw new Error("stub network failure");
      },
      () => Promise.reject(new Error("stub rejection")),
      () => undefined,
      () => new Response("not json", { status: 200 }),
      () => Response.json({}, { status: 403 }),
      () => Response.json({}, { status: 404 }),
      () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
    ]) {
      const request = async () => answer();
      assert.deepEqual(
        await observePreviewRegistryState({ desired, accessToken, request, now }),
        { state: "unknown", reason: "state-unreadable" }
      );
    }
  });

  test("refuses non-canonical input without any read", async () => {
    const desired = desiredFor(17);
    const tampered = (change) => {
      const copy = structuredClone(desired);
      change(copy);
      return copy;
    };
    const hostile = new Proxy({}, { get() { throw new Error("stub hostile getter"); } });
    const world = sandbox();
    const { request } = world;
    for (const input of [
      undefined,
      null,
      {},
      hostile,
      { desired: hostile, accessToken, request },
      { desired, accessToken: "", request },
      { desired, accessToken: "has space", request },
      { desired, accessToken, request: "not a function" },
      { desired, accessToken, request, now: 0 },
      { desired: tampered((d) => (d.resources.state.stack = registryStack)), accessToken, request },
      { desired: tampered((d) => (d.resources.state.bucket = "stub-other-bucket")), accessToken, request },
      { desired: tampered((d) => (d.resources.image_repository = "stub")), accessToken, request },
      { desired: tampered((d) => (d.environment_id = desiredFor(18).environment_id)), accessToken, request },
    ]) {
      assert.deepEqual(await observePreviewRegistryState(input), { state: "unknown", reason: "desired-invalid" });
    }
    assert.equal(world.calls.length, 0);
  });

  test("answers only with fixed reasons", () => {
    for (const edits of Object.values(refusals)) assert.ok(Object.keys(edits).length > 0);
    for (const reason of [...Object.keys(refusals), "desired-invalid", "state-unreadable", "state-changing", "state-unrelated", "state-missing", "state-busy"]) {
      assert.ok(previewRegistryStateReasons.includes(reason), reason);
    }
  });
});

describe("previewRegistryRow", () => {
  test("builds a fresh JSON row for any PR that reads as present", async () => {
    for (const pr of [1, 17, 123456789]) {
      const desired = desiredFor(pr);
      const row = previewRegistryRow(desired, created);
      assert.deepEqual(JSON.parse(JSON.stringify(row)), row);
      assert.notEqual(previewRegistryRow(desired, created), row);
      const world = sandbox();
      world.put(rowKeyOf(desired), row);
      assert.deepEqual(await observe(world, desired), presentOf(world, desired), String(pr));
    }
  });
});
