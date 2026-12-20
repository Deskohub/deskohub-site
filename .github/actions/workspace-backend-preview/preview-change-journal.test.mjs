import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { releaseFor } from "./approval-release.test-utils.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentPlanKey } from "./deployment-retirement-record.mjs";
import {
  accessToken,
  bucket,
  digest,
  encode,
  json,
  listBase,
  receiptFor,
  sha,
  storageBase,
  uploadBase,
  world,
} from "./drain-receipt.test-utils.mjs";
import { drainConfirmationKey, drainReceiptKey } from "./drain-record.mjs";
import {
  previewChangeKey,
  previewChangeSchema,
  readPreviewChange,
  unusedPreviewChange,
  writePreviewChange,
} from "./preview-change-journal.mjs";
import {
  callbackOriginDigest,
  changeFor,
  incomingFor,
  incomingHead,
  outgoingHead,
} from "./preview-change-journal.test-utils.mjs";
import { parsePreviewChangeKey } from "./preview-change-record.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { rolloutProgressKey } from "./rollout-progress-record.mjs";
import { repositoryId } from "./target.mjs";

const { createPreviewChangeRecord, readPreviewChangeHistory, replaceStoredRecord, unusedRecordKey } = storage;

const desired = incomingFor();
const environmentId = desired.environment_id;
const key = previewChangeKey(environmentId, incomingHead);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = changeFor();
const entryBytes = encode(entry);
const reasons = new Set([
  "invalid-input",
  "unverified",
  "history-present",
  "unauthorized",
  "write-conflict",
  "write-unconfirmed",
]);

const write = (w, overrides = {}) =>
  writePreviewChange({ desired, accessToken, request: w.request, entry, authorize: async () => true, ...overrides });
const read = (w, overrides = {}) => readPreviewChange({ desired, accessToken, request: w.request, ...overrides });
const unused = (w, overrides = {}) => unusedPreviewChange({ desired, accessToken, request: w.request, ...overrides });

const assertRefused = (result, reason) => {
  assert.deepEqual(result, { state: "refused", reason });
  assert.ok(reasons.has(result.reason));
};

/** A bucket already holding `bytes` as the sole original generation of `objectKey`. */
const stored = (bytes = entryBytes, objectKey = key, hooks = {}) => {
  const w = world({ hooks });
  w.write(objectKey, bytes);
  return w;
};

const shapes = (w) =>
  w.calls.map(({ url, init }) => {
    const path = `${url.origin}${url.pathname}`;
    if (path === listBase) return `list ${url.searchParams.has("versions") ? "versions" : "softDeleted"}`;
    if (path === storageBase) return "bucket";
    if (path === uploadBase) return `${init.method} upload`;
    return url.searchParams.get("alt") === "media" ? "media" : "metadata";
  });

const answer = (status, body) => () => json(status, body);

/** A head that shares its first 16 characters, and so its revision tag, with `head`. */
const sameRevision = (head) => `${head.slice(0, 16)}${"0".repeat(24)}`;

describe("previewChangeKey", () => {
  test("names one incoming head of one environment outside every other record and stack prefix", () => {
    assert.equal(key, `preview-changes/v1/${environmentId}/${incomingHead}.json`);
    assert.equal(previewChangeSchema, "workspace-preview-change/v3");
    const keys = [
      key,
      previewChangeKey(environmentId, outgoingHead),
      previewChangeKey(incomingFor(43).environment_id, incomingHead),
    ];
    assert.equal(new Set(keys).size, keys.length);
    const others = [
      approvalRecordKey,
      buildRecordKey(environmentId),
      drainReceiptKey(environmentId),
      drainConfirmationKey(environmentId),
      approvalReleaseKey(environmentId),
      deploymentPlanKey(environmentId),
      queueRemovalKey(environmentId, "workspace-paid-fulfillment"),
    ];
    for (const name of keys) {
      // No key is a listing prefix of another.
      assert.equal([...keys, ...others].filter((other) => other.startsWith(name)).length, 1);
      assert.ok(others.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parsePreviewChangeKey(key), { environmentId, headSha: incomingHead });
  });

  test("refuses anything but an environment ID and a full lowercase head SHA", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${environmentId}/x`, 42]) {
      assert.throws(() => previewChangeKey(value, incomingHead), TypeError);
    }
    for (const value of [undefined, "", sha("B"), incomingHead.slice(1), `${incomingHead}0`, `../${incomingHead}`,
      incomingHead.slice(0, 16), [incomingHead], { toString: () => incomingHead }]) {
      assert.throws(() => previewChangeKey(environmentId, value), TypeError);
    }
  });

  test("parses only exactly a preview change key", () => {
    for (const name of [
      undefined,
      `preview-changes/v0/${environmentId}/${incomingHead}.json`,
      `preview-changes/v1/${environmentId}/${sha("B")}.json`,
      `preview-changes/v1/${environmentId}/${incomingHead}.json/x`,
      `preview-changes/v1/${environmentId}/x/${incomingHead}.json`,
      `preview-changes/v1/${environmentId}.json`,
      `preview-changes/v1/${environmentId}/${incomingHead}`,
      `/preview-changes/v1/${environmentId}/${incomingHead}.json`,
    ]) {
      assert.equal(parsePreviewChangeKey(name), undefined, name);
    }
  });
});

describe("writePreviewChange", () => {
  test("creates the first generation, authorizes once just before the upload and reads it back pinned", async () => {
    const w = world();
    const asked = [];
    const result = await write(w, { authorize: async () => (asked.push(shapes(w)), true) });
    assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
    assert.deepEqual(asked, [["list versions", "list softDeleted", "bucket"]]);
    assert.deepEqual(shapes(w), [
      "list versions", "list softDeleted", "bucket", "POST upload",
      "list versions", "list softDeleted", "bucket", "metadata", "media", "list versions", "list softDeleted",
    ]);
    const [upload] = w.uploads();
    assert.deepEqual(Object.fromEntries(upload.url.searchParams), {
      uploadType: "media",
      name: key,
      ifGenerationMatch: "0",
      fields: "bucket,name,generation",
    });
    assert.deepEqual(upload.bytes, entryBytes);
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
    assert.ok(w.calls.every(({ url }) => url.pathname.includes(`/b/${bucket}`)));
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.equal(await unused(w), false);
  });

  test("stores exactly the canonical JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-change/v3","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_sha":"${incomingHead}","head_ref":"feat/pr-42",` +
        `"vercel_deployment_id":"dpl_incoming42","neon_project_id":"stub-project","neon_branch_id":"br-stub-42",` +
        `"previous_head_sha":"${outgoingHead}","previous_deployment_id":"dpl_outgoing42",` +
        `"previous_image_digest":"sha256:${digest("1")}",` +
        `"previous_callback_origin_digest":"${callbackOriginDigest("42", outgoingHead)}",` +
        `"callback_origin_digest":"${callbackOriginDigest("42", incomingHead)}","writer_endpoint":"${digest("2")}",` +
        `"approval_generation":"1680000000000001","build_generation":"1690000000000001",` +
        `"previous_digest":"${digest("3")}","workflow_id":"321","run_id":"9001","run_attempt":"1",` +
        `"controller_sha":"${sha("c")}","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts an observation at the bucket's own creation instant", async () => {
    const w = world();
    const atCreation = changeFor(desired, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
  });

  test("derives the key from desired alone and ignores any supplied key, target, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: buildRecordKey(environmentId), bucket: "other-bucket", environmentId: incomingFor(43).environment_id,
      headSha: outgoingHead, prNumber: "43", topic: "workspace-paid-fulfillment", ref: "refs/heads/main",
      url: "https://storage.googleapis.com/x", target: { limit: 1 },
    });
    assert.equal(result.state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
  });

  test("refuses non-canonical, unbound or malformed input without a request or authorization", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    const { observed_at: _observedAt, ...missing } = entry;
    const otherDesired = incomingFor(43);
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    const changedBranch = structuredClone(desired);
    changedBranch.branch.head_ref = "feat/other";
    const inherited = Object.create(entry);
    const withGetter = { ...entry };
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const withSymbol = { ...entry, [Symbol("extra")]: "x" };
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const nullPrototype = Object.assign(Object.create(null), entry);
    const decimals = ["approval_generation", "build_generation", "workflow_id", "run_id"];
    const hexDigests = [
      "writer_endpoint", "previous_digest", "previous_callback_origin_digest", "callback_origin_digest",
    ];
    const cases = [
      ...[
        { schema: "workspace-preview-change/v4" },
        { schema: "workspace-preview-change/v1" },
        { schema: "workspace-preview-change/v2" },
        { schema: "workspace-preview-approval-release/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: 42 },
        { pr_number: "042" },
        { environment_id: otherDesired.environment_id },
        { environment_id: "wp-000000-42" },
        // The incoming head is exactly the one desired names.
        { head_sha: outgoingHead },
        { head_sha: sha("d") },
        { head_sha: sha("B") },
        { head_sha: incomingHead.slice(1) },
        // The branch is desired's live branch, and a valid one.
        { head_ref: "feat/other" },
        { head_ref: "main" },
        { head_ref: "refs/heads/feat/pr-42" },
        { head_ref: "" },
        // Both approvals are valid seven-field rows.
        { vercel_deployment_id: "dpl-incoming" },
        { vercel_deployment_id: "" },
        { previous_deployment_id: "deployment" },
        { previous_deployment_id: "dpl_" },
        { neon_project_id: "Stub Project" },
        { neon_branch_id: "branch/42" },
        // Outgoing and incoming are distinct heads, deployments and revisions.
        { previous_head_sha: incomingHead },
        { previous_head_sha: sha("A") },
        { previous_head_sha: outgoingHead.slice(1) },
        { previous_head_sha: "" },
        { previous_head_sha: sameRevision(incomingHead) },
        { previous_deployment_id: "dpl_incoming42" },
        { previous_image_digest: digest("1") },
        { previous_image_digest: `sha256:${digest("A")}` },
        { previous_image_digest: `sha256:${digest("1").slice(1)}` },
        { previous_image_digest: `SHA256:${digest("1")}` },
        { previous_image_digest: `sha512:${digest("1")}` },
        { previous_image_digest: `sha256:${digest("1")}\n` },
        // Outgoing and incoming callback origins are distinct digests, never URLs.
        { callback_origin_digest: entry.previous_callback_origin_digest },
        { previous_callback_origin_digest: entry.callback_origin_digest },
        { callback_origin_digest: "https://wp-42-bbbbbbbbbbbbbbbb.preview.invalid" },
        { previous_callback_origin_digest: "https://wp-42-aaaaaaaaaaaaaaaa.preview.invalid" },
        ...decimals.flatMap((field) => [
          { [field]: "0" },
          { [field]: "01" },
          { [field]: "-1" },
          { [field]: "+1" },
          { [field]: "1.5" },
          { [field]: "1".repeat(21) },
          { [field]: "" },
          { [field]: 1690000000000001 },
        ]),
        ...hexDigests.flatMap((field) => [
          { [field]: digest("A") },
          { [field]: digest("1").slice(1) },
          { [field]: `${digest("1")}0` },
          { [field]: `sha256:${digest("1")}` },
          { [field]: digest("g") },
          { [field]: "" },
        ]),
        { run_attempt: "2" },
        { run_attempt: "0" },
        { run_attempt: 1 },
        { controller_sha: sha("C") },
        { controller_sha: sha("c").slice(1) },
        { controller_sha: "main" },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: "2026-12-16T10:11:12.3450Z" },
        { observed_at: "" },
        { observed_at: 1765879872345 },
        { extra: "x" },
      ].map((overrides) => ({ entry: changeFor(desired, overrides) })),
      { entry: changeFor(otherDesired) },
      { entry: changeFor(incomingFor(42, outgoingHead), { previous_head_sha: incomingHead }) },
      { entry: receiptFor(desired) },
      { entry: releaseFor("42", { head_sha: incomingHead }) },
      { entry: reordered },
      { entry: missing },
      { entry: inherited },
      { entry: nullPrototype },
      { entry: withGetter },
      { entry: withSymbol },
      { entry: hidden },
      { entry: JSON.stringify(entry) },
      { entry: entryBytes },
      { entry: [entry] },
      { entry: null },
      { desired: otherDesired },
      // The outgoing head's desired environment cannot carry the incoming change.
      { desired: incomingFor(42, outgoingHead) },
      { desired: changedDesired },
      { desired: changedBranch },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
      { desired: environmentId },
      { accessToken: "" },
      { accessToken: "bad token\n" },
      { accessToken: 42 },
      { request: undefined },
      { request: "fetch" },
      { authorize: undefined },
      { authorize: true },
    ];
    for (const overrides of cases) {
      const w = world();
      let asked = false;
      const authorize = async () => {
        asked = true;
        return true;
      };
      assertRefused(await write(w, { authorize, ...overrides }), "invalid-input");
      assert.equal(w.calls.length, 0, JSON.stringify(overrides));
      assert.equal(asked, false);
    }
    for (const input of [undefined, null, "input", [entry]]) {
      assertRefused(await writePreviewChange(input), "invalid-input");
    }
  });

  test("bad getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "run_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...entry }, {
      ownKeys: () => {
        throw new Error("detail");
      },
    });
    const base = { desired, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry, get accessToken() { throw new Error("detail"); } },
      { accessToken, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
      { desired, accessToken, request: w.request, authorize: assert.fail, get entry() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writePreviewChange(input), { state: "refused", reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
  });

  test("reads each input once and copies desired and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableEntry = { ...entry };
    let reads = 0;
    const input = {
      get desired() {
        reads++;
        return mutableDesired;
      },
      accessToken,
      request: w.request,
      entry: mutableEntry,
      authorize: async () => true,
    };
    const pending = writePreviewChange(input);
    mutableEntry.previous_digest = digest("f");
    mutableEntry.head_sha = sha("d");
    mutableDesired.version.head_sha = sha("d");
    mutableDesired.resources.pr_number = "43";
    input.entry = changeFor(incomingFor(43));
    assert.equal((await pending).state, "created");
    assert.equal(reads, 1);
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  for (const [name, authorize] of [
    ["false", async () => false],
    ["the string true", async () => "true"],
    ["one", async () => 1],
    ["an object", async () => ({})],
    ["a boxed true", async () => Object(true)],
    ["an object holding true", () => ({ value: true })],
    ["a rejection", async () => {
      throw new Error("authority detail");
    }],
    ["a synchronous throw", () => {
      throw new Error("authority detail");
    }],
  ]) {
    test(`refuses when authority answers ${name}, without an upload`, async () => {
      const w = world();
      assertRefused(await write(w, { authorize }), "unauthorized");
      assert.equal(w.uploads().length, 0);
      assert.equal(w.calls.length, 3);
      assert.equal(await unused(w), true);
    });
  }

  test("a synchronous literal true still authorizes", async () => {
    assert.equal((await write(world(), { authorize: () => true })).state, "created");
  });

  for (const [name, history] of [
    ["a live change", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent change", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["a soft-deleted change", { softDeleted: ["1600000000000001"] }],
    ["a soft-deleted generation beside a live one", {
      live: { generation: "1600000000000002", bytes: entryBytes }, softDeleted: ["1600000000000001"],
    }],
  ]) {
    test(`keeps the single change: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assertRefused(await write(w, { authorize: async () => (asked = true) }), "history-present");
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("refuses another object under the same prefix", async () => {
    const w = world({ objects: { [`${key}.bak`]: { softDeleted: ["1600000000000001"] } } });
    assertRefused(await write(w), "history-present");
    assert.equal(w.uploads().length, 0);
  });

  test("a foreign bucket before authorization cannot receive a change", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    let asked = false;
    assertRefused(await write(w, { authorize: () => { asked = true; return true; } }), "unverified");
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
    assert.equal(await unused(w), false);
  });

  for (const flag of ["versions", "softDeleted"]) {
    for (const [name, reply] of Object.entries({
      "a page token": () => json(200, { nextPageToken: "page-2" }),
      "a full page": () => json(200, { items: Array.from({ length: 10 }, () => null) }),
      "a forbidden listing": () => json(403, { error: { message: "provider detail" } }),
      "a malformed item": () => json(200, { items: [{ bucket, name: key, generation: 1 }] }),
      "a redirect": () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
      "a transport failure": () => {
        throw new TypeError("network detail");
      },
    })) {
      test(`refuses before authorization when the ${flag} listing returns ${name}`, async () => {
        const w = world({ hooks: { list: (listed) => (listed === flag ? reply() : undefined) } });
        let asked = false;
        assertRefused(await write(w, { authorize: async () => (asked = true) }), "unverified");
        assert.equal(asked, false);
        assert.equal(w.uploads().length, 0);
      });
    }
  }

  test("reports a precondition failure as a conflict and does not retry", async () => {
    const w = world({ hooks: { upload: () => json(412, { error: { message: "provider detail" } }) } });
    let asked = 0;
    assertRefused(await write(w, { authorize: async () => ++asked === 1 }), "write-conflict");
    assert.equal(asked, 1);
    assert.equal(w.uploads().length, 1);
    assert.equal(w.calls.length, 4);
  });

  for (const [name, upload] of Object.entries({
    "a server error": () => json(503, { error: { message: "provider detail" } }),
    "a transport failure": () => {
      throw new TypeError("network detail");
    },
    "a lost reply after a stored write": (call, { write: store }) => {
      store(key, call.bytes);
      throw new TypeError("socket hang up");
    },
    "a server error after a stored write": (call, { write: store }) => {
      store(key, call.bytes);
      return json(503, {});
    },
    "generation zero": () => json(200, { bucket, name: key, generation: "0" }),
    "another key": () => json(200, { bucket, name: previewChangeKey(environmentId, outgoingHead), generation: "1700000000000009" }),
    "another bucket": () => json(200, { bucket: "other-bucket", name: key, generation: "1700000000000009" }),
    "a body that is not JSON": () => json(200, "ok"),
  })) {
    test(`refuses an ambiguous upload answering ${name}, without a replay`, async () => {
      const w = world({ hooks: { upload } });
      let asked = 0;
      assertRefused(await write(w, { authorize: async () => ++asked > 0 }), "write-unconfirmed");
      assert.equal(asked, 1);
      assert.equal(w.uploads().length, 1);
      assert.equal(w.calls.length, 4);
    });
  }

  test("a lost reply is never replayed and leaves a change a later operator can verify", async () => {
    const w = world({
      hooks: {
        upload: (call, { write: store }) => {
          store(key, call.bytes);
          throw new TypeError("socket hang up");
        },
      },
    });
    assertRefused(await write(w), "write-unconfirmed");
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.equal(await unused(w), false);
    assertRefused(await write(w, { authorize: assert.fail }), "history-present");
    assert.equal(w.uploads().length, 1);
  });

  for (const [name, hooks] of Object.entries({
    "a newer generation after the upload": { afterUpload: ({ write: store }) => store(key, entryBytes) },
    "a soft-deleted generation after the upload": {
      afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001"),
    },
    "an upload naming a generation the history lacks": {
      upload: () => json(200, { bucket, name: key, generation: "1700000000000099" }),
    },
    "readback metadata naming another generation": {
      metadata: () => json(200, { bucket, name: key, generation: "1700000000000002", timeCreated: createdAt }),
    },
    "readback metadata created before the observation": {
      metadata: (_call, entryState) =>
        json(200, { bucket, name: key, generation: entryState.live.generation, timeCreated: "2026-12-16T10:11:12.344Z" }),
    },
    "readback metadata without a creation time": {
      metadata: (_call, entryState) => json(200, { bucket, name: key, generation: entryState.live.generation }),
    },
    "readback content of another generation": {
      media: (_call, entryState) =>
        new Response(entryState.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "readback content differing from the upload": {
      media: (_call, entryState) =>
        new Response(encode(entry, 1), { status: 200, headers: { "x-goog-generation": entryState.live.generation } }),
    },
    "a foreign bucket project on readback": {
      bucket: (() => {
        let first = true;
        return () => {
          if (!first) return json(200, { name: bucket, projectNumber: "1" });
          first = false;
        };
      })(),
    },
    "a replacement between readback content and listing": {
      media: (_call, entryState, { write: store }) => {
        const reply = new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation },
        });
        store(key, entryBytes);
        return reply;
      },
    },
  })) {
    test(`refuses with ${name}`, async () => {
      const w = world({ hooks });
      assertRefused(await write(w), "write-unconfirmed");
      assert.equal(w.uploads().length, 1);
    });
  }

  test("lets exactly one of two concurrent writers create the change", async () => {
    const w = world();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let waiting = 0;
    const authorize = async () => {
      if (++waiting === 2) release();
      await gate;
      return true;
    };
    const rival = changeFor(desired, { previous_digest: digest("4") });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), { state: "refused", reason: "write-conflict" });
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? entry : rival);
  });

  test("keeps each incoming head of a PR, and two PRs at the same head, apart", async () => {
    const w = world();
    const nextHead = incomingFor(42, sha("d"));
    const otherPr = incomingFor(43);
    assert.equal(otherPr.version.head_sha, desired.version.head_sha);
    assert.equal((await write(w)).state, "created");
    for (const sibling of [nextHead, otherPr, incomingFor(42, outgoingHead)]) {
      assert.equal(await read(w, { desired: sibling }), undefined);
      assert.equal(await unused(w, { desired: sibling }), true);
    }
    assertRefused(await write(w, { desired: otherPr }), "invalid-input");
    assertRefused(await write(w, { desired: nextHead }), "invalid-input");
    // A later handoff from B to D is its own record; B's change stays as it was.
    const onward = changeFor(nextHead, { previous_head_sha: incomingHead, previous_deployment_id: "dpl_incoming42",
      vercel_deployment_id: "dpl_next42" });
    assert.equal((await write(w, { desired: nextHead, entry: onward })).state, "created");
    assert.equal((await write(w, { desired: otherPr, entry: changeFor(otherPr) })).state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key,
      previewChangeKey(environmentId, sha("d")),
      previewChangeKey(otherPr.environment_id, incomingHead),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
    assert.deepEqual((await read(w, { desired: nextHead })).entry, onward);
    assert.deepEqual((await read(w, { desired: otherPr })).entry, changeFor(otherPr));
  });

  test("no closure receipt, approval release or other record blocks or stands in for a change", async () => {
    const w = world();
    w.write(drainReceiptKey(environmentId), encode(receiptFor(desired)));
    w.write(drainConfirmationKey(environmentId), encode(receiptFor(desired)));
    w.write(approvalReleaseKey(environmentId), encode(releaseFor("42", { head_sha: incomingHead })));
    w.write(buildRecordKey(environmentId), entryBytes);
    w.write(approvalRecordKey, entryBytes);
    w.write(previewChangeKey(environmentId, outgoingHead), entryBytes);
    assert.equal(await unused(w), true);
    assert.equal(await read(w), undefined);
    assert.equal((await write(w)).state, "created");
  });

  test("never returns provider data or credentials", async () => {
    for (const hooks of [
      { upload: () => json(503, { error: { message: `provider detail ${accessToken}` } }) },
      { list: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
      { media: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
    ]) {
      const result = await write(world({ hooks }));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
      assert.doesNotMatch(JSON.stringify(result), /provider|stub-access-token/);
    }
  });
});

describe("readPreviewChange", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(Object.keys(found.entry), Object.keys(entry));
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing change", async () => {
    assert.equal(await read(world()), undefined);
  });

  for (const [name, mutate] of Object.entries({
    "a replaced generation": (w) => w.write(key, entryBytes),
    "an earlier noncurrent generation": (w) =>
      w.at(key).noncurrent.push({ generation: "1600000000000001", bytes: entryBytes }),
    "a soft-deleted generation": (w) => w.at(key).softDeleted.push("1600000000000001"),
    "another object under the prefix": (w) => w.write(`${key}.bak`, entryBytes),
  })) {
    test(`is undefined beside ${name}`, async () => {
      const w = stored();
      mutate(w);
      assert.equal(await read(w), undefined);
    });
  }

  for (const [name, bytes] of Object.entries({
    "indented JSON": encode(entry, 1),
    "reordered fields": encode(Object.fromEntries(Object.entries(entry).reverse())),
    "an extra field": encode({ ...entry, extra: "x" }),
    "a missing field": encode({ ...entry, observed_at: undefined }),
    "a duplicated field": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"run_id":"9001"', '"run_id":"1","run_id":"9001"')
    ),
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes]),
    "a trailing newline": new Uint8Array([...entryBytes, 0x0a]),
    "leading whitespace": new Uint8Array([0x20, ...entryBytes]),
    "escaped but equal text": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"run_id"', '"run\\u005fid"')
    ),
    "invalid UTF-8": new Uint8Array([0x7b, 0xff, 0x7d]),
    "not JSON": new TextEncoder().encode("not json"),
    "a list": encode([entry]),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "the outgoing head as incoming": encode(changeFor(desired, { head_sha: outgoingHead, previous_head_sha: incomingHead })),
    "another PR": encode(changeFor(incomingFor(43))),
    "another branch": encode(changeFor(desired, { head_ref: "feat/other" })),
    "another schema": encode(changeFor(desired, { schema: "workspace-preview-change/v4" })),
    "the retired first schema": encode(changeFor(desired, { schema: "workspace-preview-change/v1" })),
    "equal callback origins": encode(changeFor(desired, { callback_origin_digest: entry.previous_callback_origin_digest })),
    "a drain receipt": encode(receiptFor(desired)),
    "an approval release": encode(releaseFor("42", { head_sha: incomingHead })),
    "a second run attempt": encode(changeFor(desired, { run_attempt: "2" })),
    "an uppercase digest": encode(changeFor(desired, { previous_digest: digest("A") })),
    "a bare image digest": encode(changeFor(desired, { previous_image_digest: digest("1") })),
    "equal deployments": encode(changeFor(desired, { previous_deployment_id: "dpl_incoming42" })),
    "a shared revision tag": encode(changeFor(desired, { previous_head_sha: sameRevision(incomingHead) })),
    "an observation after the bucket created it": encode(changeFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
    "a whole-second observation": encode(changeFor(desired, { observed_at: "2026-12-16T10:11:12Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  for (const [name, hooks] of Object.entries({
    "a foreign bucket project": { bucket: () => json(200, { name: bucket, projectNumber: "1" }) },
    "metadata of another key": {
      metadata: () => json(200, { bucket, name: approvalRecordKey, generation: "1700000000000001", timeCreated: createdAt }),
    },
    "a creation before the observation": {
      metadata: () => json(200, { bucket, name: key, generation: "1700000000000001", timeCreated: "2026-12-16T10:11:12.344Z" }),
    },
    "a creation time that is not one": {
      metadata: () => json(200, { bucket, name: key, generation: "1700000000000001", timeCreated: "2026-02-31T10:11:12Z" }),
    },
    "content of another generation": {
      media: (_call, entryState) =>
        new Response(entryState.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "a replacement between metadata and content": {
      metadata: (_call, _entryState, { write: store }) => {
        const reply = json(200, { bucket, name: key, generation: "1700000000000001", timeCreated: createdAt });
        store(key, entryBytes);
        return reply;
      },
    },
    "a replacement between content and listing": {
      media: (_call, entryState, { write: store }) => {
        const reply = new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation },
        });
        store(key, entryBytes);
        return reply;
      },
    },
    "a soft delete between content and listing": {
      media: (_call, entryState, { at }) => {
        const reply = new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation },
        });
        at(key).softDeleted.push("1600000000000001");
        return reply;
      },
    },
    "a listing naming only another generation": {
      list: (flag) => (flag === "versions" ? json(200, { items: [{ bucket, name: key, generation: "1700000000000002" }] }) : undefined),
    },
    "a redirect": {
      media: () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
    },
    "a transport failure": {
      metadata: () => {
        throw new TypeError("network detail");
      },
    },
    "a server error": { list: () => json(503, { error: { message: "provider detail" } }) },
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = world({ hooks });
      w.write(key, entryBytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("is undefined for bad input, without a request", async () => {
    const w = stored();
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    for (const overrides of [
      { desired: undefined },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await readPreviewChange(input), undefined);
    assert.equal(
      await readPreviewChange({ accessToken, request: w.request, get desired() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("binds the change to the PR's live branch", async () => {
    const w = stored();
    const renamed = desiredPreviewEnvironment({
      repository_id: repositoryId, pr_number: 42, head_sha: incomingHead, head_ref: "feat/other",
    });
    assert.equal(renamed.environment_id, environmentId);
    assert.equal(await read(w, { desired: renamed }), undefined);
    assert.equal(await unused(w, { desired: renamed }), false);
    assertRefused(await write(w, { desired: renamed, authorize: assert.fail }), "invalid-input");
    assert.equal(w.uploads().length, 0);
    assert.deepEqual((await read(w))?.entry, entry);
  });

  test("is undefined for the change of another head of the same PR", async () => {
    const w = stored();
    assert.equal(await read(w, { desired: incomingFor(42, outgoingHead) }), undefined);
    assert.equal(await read(w, { desired: incomingFor(42, sha("d")) }), undefined);
  });

  test("ignores changes under an older or foreign layout", async () => {
    const w = world();
    for (const name of [
      `preview-changes/v0/${environmentId}/${incomingHead}.json`,
      `preview-changes/${environmentId}/${incomingHead}.json`,
      `preview-changes/v1/${environmentId}.json`,
      `preview-changes/v1/${environmentId}/${incomingHead.toUpperCase()}.json`,
      `preview-changes/v1/${environmentId}/${incomingHead.slice(0, 16)}.json`,
    ]) {
      w.write(name, entryBytes);
    }
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), true);
  });

  test("returns a fresh copy each time", async () => {
    const w = stored();
    const first = await read(w);
    first.entry.run_id = "1";
    assert.deepEqual((await read(w)).entry, entry);
  });
});

describe("unusedPreviewChange", () => {
  test("is true for an empty history in the verified bucket, with reads only", async () => {
    const w = world();
    assert.equal(await unused(w), true);
    assert.deepEqual(shapes(w), ["bucket", "list versions", "list softDeleted"]);
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  for (const [name, objects] of Object.entries({
    "a live object": { [key]: { live: { generation: "1600000000000001", bytes: entryBytes } } },
    "a noncurrent generation": { [key]: { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] } },
    "a soft-deleted generation": { [key]: { softDeleted: ["1600000000000001"] } },
    "another object under the prefix": { [`${key}.bak`]: { softDeleted: ["1600000000000001"] } },
  })) {
    test(`is false with ${name}`, async () => {
      assert.equal(await unused(world({ objects })), false);
    });
  }

  for (const [name, hooks] of Object.entries({
    "a foreign bucket project": { bucket: () => json(200, { name: bucket, projectNumber: "1" }) },
    "another bucket name": { bucket: () => json(200, { name: "other-bucket", projectNumber: "1" }) },
    "a bucket transport failure": { bucket: () => { throw new TypeError("network detail"); } },
    "a page token": { list: (flag) => (flag === "softDeleted" ? json(200, { nextPageToken: "x" }) : undefined) },
    "a forbidden listing": { list: answer(403, {}) },
    "a malformed listing": { list: answer(200, { items: {} }) },
    "an extra listing field": { list: answer(200, { items: [], prefixes: [] }) },
    "a listing transport failure": { list: () => { throw new TypeError("network detail"); } },
  })) {
    test(`is false for ${name}`, async () => {
      const w = world({ hooks });
      assert.equal(await unused(w), false);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("is false for bad input, without a request", async () => {
    const w = world();
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { accessToken: 42 },
      { request: "fetch" },
    ]) {
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await unusedPreviewChange(input), false);
    assert.equal(
      await unusedPreviewChange({ desired, request: w.request, get accessToken() { throw new Error("detail"); } }),
      false
    );
    assert.equal(w.calls.length, 0);
  });
});

describe("storage keeps preview changes apart from every other record", () => {
  const foreign = "wp-000000-42";
  const otherKeys = [
    approvalRecordKey,
    buildRecordKey(environmentId),
    drainReceiptKey(environmentId),
    drainConfirmationKey(environmentId),
    approvalReleaseKey(environmentId),
    deploymentPlanKey(environmentId),
    queueRemovalKey(environmentId, "workspace-paid-fulfillment"),
    rolloutProgressKey(environmentId, incomingHead, "image"),
  ];
  // Every storage entry point the module exports, by role. A new export must
  // be placed here, so it cannot silently reach a preview change.
  const helpers = new Set(["validRecordSource", "authorizeRecordWrite"]);
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));
  const others = new Set(["replaceStoredRecord", "unusedRecordKey"]);

  test("names every storage entry point", () => {
    const placed = new Set([...helpers, ...writers, ...histories, ...others]);
    assert.deepEqual(Object.keys(storage).filter((name) => !placed.has(name)), []);
    assert.ok(writers.includes("createPreviewChangeRecord"));
    assert.ok(histories.includes("readPreviewChangeHistory"));
  });

  test("the change writer reaches only canonical changes to the head their own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => { asked = true; return true; } };
    for (const [target, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [previewChangeKey(environmentId, outgoingHead), entryBytes],
      [previewChangeKey(environmentId, sha("d")), entryBytes],
      [previewChangeKey(incomingFor(43).environment_id, incomingHead), entryBytes],
      [`preview-changes/v1/${foreign}/${incomingHead}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-changes/v0/${environmentId}/${incomingHead}.json`, entryBytes],
      [`preview-changes/v1/${environmentId}/${incomingHead}.json/x`, entryBytes],
      [`preview-changes/v1/${environmentId}/x/${incomingHead}.json`, entryBytes],
      [`preview-changes/v1/${environmentId}/${incomingHead.toUpperCase()}.json`, entryBytes],
      [key, encode(receiptFor(desired))],
      [key, encode(releaseFor("42", { head_sha: incomingHead }))],
      [key, encode(entry, 2)],
      [key, new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes])],
      [key, encode(changeFor(incomingFor(43)))],
      [key, encode(changeFor(desired, { previous_head_sha: incomingHead }))],
      [key, encode(changeFor(desired, { previous_deployment_id: "dpl_incoming42" }))],
      [key, encode(changeFor(desired, { head_ref: "main" }))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assertRefused(await createPreviewChangeRecord({ ...source, key: target, bytes }), "invalid-input");
    }
    for (const input of [undefined, null, "input"]) assertRefused(await createPreviewChangeRecord(input), "invalid-input");
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the incoming head by key; the journal also pins the branch.
    const otherBranch = encode(changeFor(desired, { head_ref: "feat/other" }));
    assert.equal((await createPreviewChangeRecord({ ...source, key, bytes: otherBranch })).state, "created");
  });

  test("the change writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createPreviewChangeRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer refuses a change key and change bytes", async () => {
    const w = world();
    for (const name of writers.filter((writer) => writer !== "createPreviewChangeRecord")) {
      for (const [target, bytes] of [[key, entryBytes], [key, encode(receiptFor(desired))], ...otherKeys.map((other) => [other, entryBytes])]) {
        assertRefused(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          "invalid-input"
        );
      }
    }
    assert.equal(w.calls.length, 0);
  });

  test("every history but the change history refuses a change key, and the change history refuses every other key", async () => {
    const w = world();
    for (const name of histories.filter((history) => history !== "readPreviewChangeHistory")) {
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    for (const target of [undefined, ...otherKeys, `${key}.bak`, `preview-changes/v1/${foreign}/${incomingHead}.json`]) {
      await assert.rejects(readPreviewChangeHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readPreviewChangeHistory(undefined), { reason: "invalid-input" });
    assert.equal(w.calls.length, 0);
    assert.deepEqual(await readPreviewChangeHistory({ key, accessToken, request: w.request }), { stored: [], softDeleted: [] });
  });

  test("ordinary creation, replacement and the unused check cannot target a change", async () => {
    const w = stored();
    for (const target of [key, previewChangeKey(incomingFor(43).environment_id, outgoingHead)]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: target }, "1700000000000001", entryBytes), {
        reason: "invalid-scope",
      });
      assert.equal(await unusedRecordKey({ key: target, accessToken, request: w.request }), false);
    }
    assert.equal(w.calls.length, 0);
  });
});
