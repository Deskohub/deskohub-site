import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { buildRecordKey, buildRecordSchema, observeBuildRecord, readBuildRecord } from "./build-record.mjs";

// A synthetic Cloud Storage. Every value is a stub; nothing here reaches a
// real bucket.
const accessToken = "stub-access-token";
const repositoryId = 1015951989;
const workflowId = "1234567";
const sha = (char) => char.repeat(40);
const bucket = previewEnvironmentState.bucket;

const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

const owner = (overrides = {}) => ({
  run_id: "9001",
  run_attempt: "1",
  workflow_sha: sha("b"),
  head_sha: sha("a"),
  ...overrides,
});

const recordFor = (desired, overrides = {}) => ({
  schema: buildRecordSchema,
  repository_id: String(repositoryId),
  environment_id: desired.environment_id,
  pr_number: desired.resources.pr_number,
  workflow_id: workflowId,
  owner: null,
  ...overrides,
});

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const notFound = () => json(404, { error: { code: 404, status: "NOT_FOUND" } });

/**
 * One bucket holding at most one record. `media` and the metadata hooks let a
 * test move the object between reads.
 */
const world = (desired, { record, generation = "1700000000000001", ...hooks } = {}) => {
  const key = buildRecordKey(desired.environment_id);
  const base = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
  const state = { generation, record };
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    const parsed = new URL(url);
    const path = `${parsed.origin}${parsed.pathname}`;
    if (path === base) {
      return hooks.bucket?.() ?? json(200, { name: bucket, projectNumber: "759037106024" });
    }
    if (path === `${base}/o/${encodeURIComponent(key)}`) {
      if (parsed.searchParams.get("alt") === "media") {
        if (hooks.media) return hooks.media(parsed, state);
        if (state.record === undefined) return notFound();
        if (parsed.searchParams.get("ifGenerationMatch") !== state.generation) {
          return json(412, { error: { code: 412 } });
        }
        return json(200, state.record, { "x-goog-generation": state.generation });
      }
      const response = hooks.metadata?.(state);
      if (state.record === undefined) return notFound();
      return response ?? json(200, { bucket, name: key, generation: state.generation });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { request, calls, state, key };
};

const read = (desired, request, overrides = {}) =>
  readBuildRecord({ desired, accessToken, workflowId, request, ...overrides });

describe("buildRecordKey", () => {
  test("names the environment's record outside the Alchemy stack prefix", () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    assert.equal(key, `preview-builds/v1/${desired.environment_id}.json`);
    assert.ok(!key.startsWith(`${previewEnvironmentState.stack}/`));
  });

  test("refuses anything but an environment ID", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${desiredFor().environment_id}/x`, 42]) {
      assert.throws(() => buildRecordKey(value), TypeError);
    }
  });
});

test("only missing metadata for this object in the verified bucket indicates absence", async () => {
  const desired = desiredFor();
  const record = recordFor(desired);
  const observe = ({ request }) => observeBuildRecord({ desired, accessToken, workflowId, request });
  assert.deepEqual(await observe(world(desired)), { state: "absent" });
  assert.deepEqual(await observe(world(desired, { record })), {
    state: "present", value: { generation: "1700000000000001", claim: null },
  });
  for (const [label, invalid] of [
    ["bucket missing", { bucket: notFound }],
    ["metadata inaccessible", { metadata: () => json(403, {}) }],
    ["metadata failed", { metadata: () => json(503, {}) }],
    ["generation vanished", { media: notFound }],
    ["malformed record", { record: {} }],
  ]) {
    const source = world(desired, { record, ...invalid });
    assert.equal((await observe(source)).state, "unknown", label);
    assert.equal(await read(desired, source.request), undefined, label);
  }
});

describe("readBuildRecord", () => {
  test("reads an initialized idle record", async () => {
    const desired = desiredFor();
    const { request, calls } = world(desired, { record: recordFor(desired) });
    assert.deepEqual(await read(desired, request), { generation: "1700000000000001", claim: null });
    assert.equal(calls.length, 3);
    const media = new URL(calls[2].url);
    assert.equal(media.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.equal(media.searchParams.get("generation"), null);
    assert.ok(calls.every(({ init }) => init.headers.Authorization === `Bearer ${accessToken}`));
  });

  test("returns a claim flattened with its binding", async () => {
    const desired = desiredFor();
    const { request } = world(desired, { record: recordFor(desired, { owner: owner() }) });
    assert.deepEqual(await read(desired, request), {
      generation: "1700000000000001",
      claim: {
        repository_id: String(repositoryId),
        environment_id: desired.environment_id,
        pr_number: "42",
        workflow_id: workflowId,
        run_id: "9001",
        run_attempt: "1",
        workflow_sha: sha("b"),
        head_sha: sha("a"),
      },
    });
  });

  test("keeps a claim from an older head of the same PR", async () => {
    const desired = desiredFor(42, sha("c"));
    const { request } = world(desired, { record: recordFor(desired, { owner: owner({ head_sha: sha("a") }) }) });
    const result = await read(desired, request);
    assert.equal(result.claim.head_sha, sha("a"));
  });

  test("never reads a missing record as idle", async () => {
    const desired = desiredFor();
    const { request } = world(desired);
    assert.equal(await read(desired, request), undefined);
  });

  test("refuses an unverified desired environment, credential, workflow or transport", async () => {
    const desired = desiredFor();
    const { request, calls } = world(desired, { record: recordFor(desired) });
    const tampered = structuredClone(desired);
    tampered.resources.state.bucket = "another-bucket";
    const foreignRepository = desiredPreviewEnvironment({
      repository_id: 1,
      pr_number: 42,
      head_sha: sha("a"),
      head_ref: "feat/pr-42",
    });
    for (const overrides of [
      { desired: undefined },
      { desired: tampered },
      { desired: foreignRepository },
      { accessToken: undefined },
      { accessToken: "bad token" },
      { workflowId: undefined },
      { workflowId: 1234567 },
      { workflowId: "0" },
      { workflowId: "01" },
      { workflowId: "12a" },
      { request: "fetch" },
    ]) {
      assert.equal(await read(desired, request, overrides), undefined);
    }
    assert.equal(calls.length, 0);
  });

  test("refuses a bucket outside the sandbox project", async () => {
    const desired = desiredFor();
    for (const response of [
      () => json(200, { name: bucket, projectNumber: "1" }),
      () => json(200, { name: "other", projectNumber: "759037106024" }),
      () => json(200, { name: bucket }),
      () => json(403, { error: { code: 403 } }),
      notFound,
    ]) {
      const { request, calls } = world(desired, { record: recordFor(desired), bucket: response });
      assert.equal(await read(desired, request), undefined);
      assert.equal(calls.length, 1);
    }
  });

  test("refuses unexact object metadata", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    for (const metadata of [
      { bucket: "other", name: key, generation: "1" },
      { bucket, name: `${key}.tmp`, generation: "1" },
      { bucket, name: key, generation: 1 },
      { bucket, name: key, generation: "0" },
      { bucket, name: key, generation: "-1" },
      { bucket, name: key },
      [],
      "not json",
    ]) {
      const { request } = world(desired, {
        record: recordFor(desired),
        metadata: () => json(200, metadata),
      });
      assert.equal(await read(desired, request), undefined);
    }
  });

  test("fails closed on transport failures, redirects and non-200 answers", async () => {
    const desired = desiredFor();
    const failures = [
      () => {
        throw new TypeError("network");
      },
      () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
      () => json(500, {}),
      () => json(429, {}),
      () => notFound(),
      () => ({ status: 200 }),
    ];
    for (const failure of failures) {
      const { request } = world(desired, { record: recordFor(desired), media: failure });
      assert.equal(await read(desired, request), undefined);
      const { request: metadataRequest } = world(desired, { record: recordFor(desired), metadata: failure });
      assert.equal(await read(desired, metadataRequest), undefined);
    }
  });

  test("refuses a body over the bound", async () => {
    const desired = desiredFor();
    const { request } = world(desired, {
      record: recordFor(desired),
      media: (_, state) =>
        json(200, { ...state.record, padding: "x".repeat(8192) }, { "x-goog-generation": state.generation }),
    });
    assert.equal(await read(desired, request), undefined);
  });

  test("refuses a record that changed between metadata and media reads", async () => {
    const desired = desiredFor();
    const replaced = world(desired, {
      record: recordFor(desired),
      metadata: (state) => {
        const response = json(200, {
          bucket,
          name: buildRecordKey(desired.environment_id),
          generation: state.generation,
        });
        // A concurrent writer replaces the object right after the metadata read.
        state.generation = "1700000000000002";
        state.record = recordFor(desired, { owner: owner() });
        return response;
      },
    });
    assert.equal(await read(desired, replaced.request), undefined);

    const mislabelled = world(desired, {
      record: recordFor(desired),
      media: (_, state) => json(200, state.record, { "x-goog-generation": "1700000000000002" }),
    });
    assert.equal(await read(desired, mislabelled.request), undefined);

    const unlabelled = world(desired, {
      record: recordFor(desired),
      media: (_, state) => json(200, state.record),
    });
    assert.equal(await read(desired, unlabelled.request), undefined);

    const encoded = world(desired, {
      record: recordFor(desired),
      media: (_, state) =>
        json(200, state.record, { "x-goog-generation": state.generation, "x-goog-stored-content-encoding": "gzip" }),
    });
    assert.equal(await read(desired, encoded.request), undefined);
  });

  test("concurrent reads each report the generation they verified", async () => {
    const desired = desiredFor();
    const { request, state } = world(desired, { record: recordFor(desired) });
    const first = read(desired, request);
    const second = read(desired, request);
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, { generation: state.generation, claim: null });
    assert.deepEqual(b, a);
  });

  test("refuses stale and foreign bindings", async () => {
    const desired = desiredFor();
    const other = desiredFor(43);
    for (const overrides of [
      { workflow_id: "7654321" },
      { repository_id: "1" },
      { pr_number: "43" },
      { environment_id: other.environment_id },
      { environment_id: other.environment_id, pr_number: "43" },
      { schema: "workspace-preview-build/v2" },
    ]) {
      const { request } = world(desired, { record: recordFor(desired, overrides) });
      assert.equal(await read(desired, request), undefined);
    }
    // Another PR's whole, valid record under this PR's key is still foreign.
    const { request } = world(desired, { record: recordFor(other) });
    assert.equal(await read(desired, request), undefined);
  });

  test("refuses malformed records and owners", async () => {
    const desired = desiredFor();
    const base = recordFor(desired);
    const { owner: _omitted, ...withoutOwner } = base;
    const records = [
      null,
      [],
      "idle",
      withoutOwner,
      { ...base, extra: true },
      { ...base, repository_id: repositoryId },
      { ...base, pr_number: 42 },
      { ...base, workflow_id: Number(workflowId) },
      { ...base, owner: {} },
      { ...base, owner: "9001" },
      { ...base, owner: { ...owner(), extra: "1" } },
      { ...base, owner: (({ run_attempt: _, ...rest }) => rest)(owner()) },
      { ...base, owner: owner({ run_id: 9001 }) },
      { ...base, owner: owner({ run_id: "0" }) },
      { ...base, owner: owner({ run_attempt: "01" }) },
      { ...base, owner: owner({ run_attempt: "" }) },
      { ...base, owner: owner({ workflow_sha: sha("B") }) },
      { ...base, owner: owner({ workflow_sha: sha("b").slice(1) }) },
      { ...base, owner: owner({ head_sha: `${sha("a")}0` }) },
      { ...base, owner: owner({ head_sha: null }) },
    ];
    for (const record of records) {
      const { request } = world(desired, { record });
      assert.equal(await read(desired, request), undefined, JSON.stringify(record));
    }
    for (const body of ["", "{", "\xff", "null"]) {
      const { request } = world(desired, {
        record: base,
        media: (_, state) => new Response(body, { status: 200, headers: { "x-goog-generation": state.generation } }),
      });
      assert.equal(await read(desired, request), undefined);
    }
  });

  test("never leaks a credential or provider message", async () => {
    const desired = desiredFor();
    const { request } = world(desired, {
      record: recordFor(desired),
      media: () => json(500, { error: { message: `leak ${accessToken}` } }),
    });
    const result = await read(desired, request);
    assert.equal(result, undefined);
  });
});
