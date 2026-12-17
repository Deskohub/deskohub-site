import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { drainReceiptKey } from "./drain-receipt.mjs";
import {
  accessToken,
  bucket,
  desiredFor,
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
import { queueRemovalKey, readQueueRemoval, unusedQueueRemoval, writeQueueRemoval } from "./queue-removal-journal.mjs";
import {
  createDrainRecord,
  createInitialRecord,
  createQueueRemovalRecord,
  readDrainHistory,
  readQueueRemovalHistory,
  replaceStoredRecord,
  unusedRecordKey,
} from "./record-storage-write.mjs";
import { repositoryId } from "./target.mjs";

const desired = desiredFor();
const topic = "workspace-paid-fulfillment";
const otherTopic = "workspace-cache-invalidation";
const key = queueRemovalKey(desired.environment_id, topic);
const createdAt = "2026-12-16T10:11:12.529Z";

/** A canonical intent for `desired` and `entryTopic`, fields in canonical order. */
const entryFor = (target = desired, entryTopic = topic, overrides = {}) => ({
  schema: "workspace-preview-queue-removal/v1",
  repository_id: String(repositoryId),
  pr_number: target.resources.pr_number,
  environment_id: target.environment_id,
  head_sha: target.version.head_sha,
  topic: entryTopic,
  drain_generation: "1690000000000001",
  previous_generation: "1690000000000002",
  row_generation: "1690000000000003",
  marker_generation: "1690000000000004",
  marker_digest: digest("1"),
  before_digest: digest("2"),
  after_digest: digest("3"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  closed_at: "2026-12-16T10:11:12Z",
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});

const entry = entryFor();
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
  writeQueueRemoval({ desired, topic, accessToken, request: w.request, entry, authorize: async () => true, ...overrides });

const read = (w, overrides = {}) => readQueueRemoval({ desired, topic, accessToken, request: w.request, ...overrides });

const unused = (w, overrides = {}) =>
  unusedQueueRemoval({ desired, topic, accessToken, request: w.request, ...overrides });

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

describe("queueRemovalKey", () => {
  test("names one queue of one environment outside every other record and stack prefix", () => {
    assert.equal(key, `preview-queue-removals/v1/${desired.environment_id}/${topic}.json`);
    const keys = previewQueueTopics.map((queue) => queueRemovalKey(desired.environment_id, queue));
    assert.equal(new Set(keys).size, previewQueueTopics.length);
    for (const name of keys) {
      assert.notEqual(name, drainReceiptKey(desired.environment_id));
      assert.notEqual(name, buildRecordKey(desired.environment_id));
      // No key is a listing prefix of another.
      assert.equal(keys.filter((other) => other.startsWith(name)).length, 1);
    }
  });

  test("refuses anything but an environment ID and a canonical topic", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${desired.environment_id}/x`, 42]) {
      assert.throws(() => queueRemovalKey(value, topic), TypeError);
    }
    for (const value of [
      undefined, "", "paid-fulfillment", "workspace-email-campaign-send", `${topic}/x`, `../${topic}`,
      topic.toUpperCase(), ` ${topic}`, "toString", "__proto__", 0, [topic],
    ]) {
      assert.throws(() => queueRemovalKey(desired.environment_id, value), TypeError);
    }
  });
});

describe("writeQueueRemoval", () => {
  test("creates the first generation, authorizes once just before the upload and reads it back pinned", async () => {
    const w = world();
    const asked = [];
    const result = await write(w, {
      authorize: async () => {
        asked.push(shapes(w));
        return true;
      },
    });
    assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
    assert.deepEqual(asked, [["list versions", "list softDeleted", "bucket"]]);
    assert.deepEqual(shapes(w), [
      "list versions",
      "list softDeleted",
      "bucket",
      "POST upload",
      "list versions",
      "list softDeleted",
      "bucket",
      "metadata",
      "media",
      "list versions",
      "list softDeleted",
    ]);
    const [upload] = w.uploads();
    assert.deepEqual(Object.fromEntries(upload.url.searchParams), {
      uploadType: "media",
      name: key,
      ifGenerationMatch: "0",
      fields: "bucket,name,generation",
    });
    assert.equal(upload.init.headers["Content-Type"], "application/json");
    assert.deepEqual(upload.bytes, entryBytes);
    const metadata = w.calls.find((call) => shapes({ calls: [call] })[0] === "metadata");
    assert.equal(metadata.url.searchParams.get("fields"), "bucket,name,generation,timeCreated");
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
  });

  test("stores exactly the canonical JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-queue-removal/v1","repository_id":"${entry.repository_id}","pr_number":"42",` +
        `"environment_id":"${desired.environment_id}","head_sha":"${sha("a")}","topic":"${topic}",` +
        `"drain_generation":"1690000000000001","previous_generation":"1690000000000002",` +
        `"row_generation":"1690000000000003","marker_generation":"1690000000000004",` +
        `"marker_digest":"${digest("1")}","before_digest":"${digest("2")}","after_digest":"${digest("3")}",` +
        `"workflow_id":"321","run_id":"9001","run_attempt":"1","controller_sha":"${sha("c")}",` +
        `"closed_at":"2026-12-16T10:11:12Z","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts an observation at the closure's own instant", async () => {
    const w = world();
    const atClosure = entryFor(desired, topic, { observed_at: "2026-12-16T10:11:12.000Z" });
    assert.equal((await write(w, { entry: atClosure })).state, "created");
    assert.deepEqual((await read(w)).entry, atClosure);
  });

  test("refuses non-canonical, unbound or malformed input without a request or authorization", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    const { observed_at: _observedAt, ...missing } = entry;
    const otherDesired = desiredFor(43);
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    const inherited = Object.create(entry);
    const withGetter = { ...entry };
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const withSymbol = { ...entry, [Symbol("extra")]: "x" };
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const nullPrototype = Object.assign(Object.create(null), entry);
    const cases = [
      ...[
        { schema: "workspace-preview-queue-removal/v2" },
        { schema: "workspace-preview-drain/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: 42 },
        { pr_number: "042" },
        { environment_id: otherDesired.environment_id },
        { head_sha: sha("b") },
        { head_sha: sha("A") },
        { head_sha: "a".repeat(39) },
        { topic: otherTopic },
        { topic: "paid-fulfillment" },
        { topic: "workspace-email-campaign-send" },
        { topic: undefined },
        ...["drain_generation", "previous_generation", "row_generation", "marker_generation"].flatMap((field) => [
          { [field]: "0" },
          { [field]: "01" },
          { [field]: "-1" },
          { [field]: "1".repeat(21) },
          { [field]: 1690000000000001 },
        ]),
        { marker_generation: "1690000000000003" },
        ...["marker_digest", "before_digest", "after_digest"].flatMap((field) => [
          { [field]: digest("A") },
          { [field]: digest("1").slice(1) },
          { [field]: `sha256:${digest("1")}` },
          { [field]: digest("g") },
        ]),
        { after_digest: digest("2") },
        { workflow_id: "0" },
        { workflow_id: "abc" },
        { run_id: "" },
        { run_id: "1.5" },
        { run_attempt: "2" },
        { run_attempt: 1 },
        { controller_sha: sha("C") },
        { controller_sha: sha("c").slice(1) },
        { controller_sha: "main" },
        { closed_at: "2026-12-16T10:11:12.000Z" },
        { closed_at: "2026-12-16T10:11:12+00:00" },
        { closed_at: "2026-02-30T10:11:12Z" },
        { closed_at: "" },
        { closed_at: "2026-12-16T10:11:13Z" },
        { observed_at: "2026-12-16T10:11:11.999Z" },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: "2026-12-16T10:11:12.3450Z" },
        { observed_at: "" },
        { observed_at: 1765879872345 },
        { extra: "x" },
      ].map((overrides) => ({ entry: entryFor(desired, topic, overrides) })),
      { entry: entryFor(otherDesired) },
      { entry: entryFor(desired, otherTopic) },
      { entry: receiptFor(desired) },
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
      { topic: otherTopic },
      { topic: "workspace-email-campaign-send" },
      { topic: undefined },
      { topic: [topic] },
      { topic: { toString: () => topic } },
      { desired: otherDesired },
      { desired: desiredFor(42, sha("b")) },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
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
      assert.equal(w.calls.length, 0);
      assert.equal(asked, false);
    }
    for (const input of [undefined, null, "input", [entry]]) {
      assertRefused(await writeQueueRemoval(input), "invalid-input");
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
    const base = { desired, topic, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry, get topic() { throw new Error("detail"); } },
      { topic, accessToken, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writeQueueRemoval(input), { state: "refused", reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
  });

  test("copies desired, topic and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableEntry = { ...entry };
    const input = { desired: mutableDesired, topic, accessToken, request: w.request, entry: mutableEntry,
      authorize: async () => true };
    const pending = writeQueueRemoval(input);
    mutableEntry.after_digest = digest("f");
    mutableDesired.resources.pr_number = "43";
    input.topic = otherTopic;
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  for (const [name, history] of [
    ["a live object", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent generation", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["a soft-deleted generation", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`refuses a key with ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assertRefused(await write(w, { authorize: async () => (asked = true) }), "history-present");
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("refuses another object under the same prefix", async () => {
    const w = world({ objects: { [`${key}.bak`]: { softDeleted: ["1600000000000001"] } } });
    assertRefused(await write(w), "history-present");
    assert.equal(w.uploads().length, 0);
  });

  test("a foreign bucket before authorization cannot receive an intent", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    let asked = false;
    assertRefused(await write(w, { authorize: () => { asked = true; return true; } }), "unverified");
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
  });

  for (const flag of ["versions", "softDeleted"]) {
    for (const [name, answer] of Object.entries({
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
        const w = world({ hooks: { list: (listed) => (listed === flag ? answer() : undefined) } });
        let asked = false;
        assertRefused(await write(w, { authorize: async () => (asked = true) }), "unverified");
        assert.equal(asked, false);
        assert.equal(w.uploads().length, 0);
      });
    }
  }

  for (const [name, authorize] of [
    ["false", async () => false],
    ["a truthy non-true value", async () => "true"],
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
    });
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
    "another key": () => json(200, { bucket, name: drainReceiptKey(desired.environment_id), generation: "1700000000000009" }),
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

  test("a lost reply leaves an intent that cleanup can still read, pinned to its one generation", async () => {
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
    assertRefused(await write(w), "history-present");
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
    "readback content with a stored encoding": {
      media: (_call, entryState) =>
        new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation, "x-goog-stored-content-encoding": "gzip" },
        }),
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
        const answer = new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation },
        });
        store(key, entryBytes);
        return answer;
      },
    },
  })) {
    test(`refuses with ${name}`, async () => {
      const w = world({ hooks });
      assertRefused(await write(w), "write-unconfirmed");
      assert.equal(w.uploads().length, 1);
    });
  }

  test("lets exactly one of two concurrent writers create the intent", async () => {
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
    const rival = entryFor(desired, topic, { after_digest: digest("4") });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), { state: "refused", reason: "write-conflict" });
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? entry : rival);
  });

  test("keeps each queue of a PR, and two PRs at the same head, apart", async () => {
    const w = world();
    const other = desiredFor(43);
    assert.equal(other.version.head_sha, desired.version.head_sha);
    assert.equal((await write(w)).state, "created");
    assert.equal(await read(w, { topic: otherTopic }), undefined);
    assert.equal(await unused(w, { topic: otherTopic }), true);
    assert.equal(await read(w, { desired: other }), undefined);
    assertRefused(await write(w, { desired: other }), "invalid-input");
    assert.equal((await write(w, { topic: otherTopic, entry: entryFor(desired, otherTopic) })).state, "created");
    assert.equal((await write(w, { desired: other, entry: entryFor(other) })).state, "created");
    assert.deepEqual(
      w.uploads().map(({ url }) => url.searchParams.get("name")),
      [key, queueRemovalKey(desired.environment_id, otherTopic), queueRemovalKey(other.environment_id, topic)]
    );
    assert.deepEqual((await read(w)).entry, entry);
    assert.deepEqual((await read(w, { topic: otherTopic })).entry, entryFor(desired, otherTopic));
    assert.deepEqual((await read(w, { desired: other })).entry, entryFor(other));
  });

  test("a drain receipt neither blocks nor stands in for an intent", async () => {
    const w = stored(encode(receiptFor(desired)), drainReceiptKey(desired.environment_id));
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

describe("readQueueRemoval", () => {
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

  test("is undefined for a missing intent", async () => {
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
    "escaped but equal text": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"run_id"', '"run\\u005fid"')
    ),
    "invalid UTF-8": new Uint8Array([0x7b, 0xff, 0x7d]),
    "not JSON": new TextEncoder().encode("not json"),
    "a list": encode([entry]),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(entryFor(desired, topic, { head_sha: sha("b") })),
    "another PR": encode(entryFor(desiredFor(43))),
    "another topic": encode(entryFor(desired, otherTopic)),
    "another schema": encode(entryFor(desired, topic, { schema: "workspace-preview-queue-removal/v2" })),
    "a drain receipt": encode(receiptFor(desired)),
    "a second run attempt": encode(entryFor(desired, topic, { run_attempt: "2" })),
    "an uppercase digest": encode(entryFor(desired, topic, { marker_digest: digest("A") })),
    "equal digests": encode(entryFor(desired, topic, { after_digest: digest("2") })),
    "equal marker and row": encode(entryFor(desired, topic, { marker_generation: "1690000000000003" })),
    "an observation before closure": encode(entryFor(desired, topic, { observed_at: "2026-12-16T10:11:11.000Z" })),
    "a fractional closure": encode(entryFor(desired, topic, { closed_at: "2026-12-16T10:11:12.000Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      assert.equal(await read(stored(bytes)), undefined);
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
        const answer = json(200, { bucket, name: key, generation: "1700000000000001", timeCreated: createdAt });
        store(key, entryBytes);
        return answer;
      },
    },
    "a replacement between content and listing": {
      media: (_call, entryState, { write: store }) => {
        const answer = new Response(entryState.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entryState.live.generation },
        });
        store(key, entryBytes);
        return answer;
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
      { topic: undefined },
      { topic: "workspace-email-campaign-send" },
      { topic: "paid-fulfillment" },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await readQueueRemoval(input), undefined);
    assert.equal(
      await readQueueRemoval({ topic, accessToken, request: w.request, get desired() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("is undefined for an intent of an older head of the same PR", async () => {
    const w = stored();
    assert.equal(await read(w, { desired: desiredFor(42, sha("b")) }), undefined);
    assert.equal(w.uploads().length, 0);
  });

  test("ignores intents under an older or foreign layout", async () => {
    const w = world();
    for (const name of [
      `preview-queue-removals/v0/${desired.environment_id}/${topic}.json`,
      `preview-queue-removals/${desired.environment_id}/${topic}.json`,
      `preview-queue-removals/v1/${desired.environment_id}/paid-fulfillment.json`,
      `preview-queue-removals/v1/${desired.environment_id}.json`,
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

describe("unusedQueueRemoval", () => {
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
      { topic: undefined },
      { topic: "workspace-email-campaign-send" },
      { accessToken: 42 },
      { request: "fetch" },
    ]) {
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await unusedQueueRemoval(input), false);
    assert.equal(
      await unusedQueueRemoval({ desired, accessToken, request: w.request, get topic() { throw new Error("detail"); } }),
      false
    );
    assert.equal(w.calls.length, 0);
  });
});

describe("storage keeps intents apart from every other record", () => {
  const drainKey = drainReceiptKey(desired.environment_id);
  const drainBytes = encode(receiptFor(desired));
  const foreign = "wp-000000-42";

  test("the intent writer reaches only canonical intents at their own key, even on a direct call", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => { asked = true; return true; } };
    for (const [target, bytes] of [
      [drainKey, drainBytes],
      [drainKey, entryBytes],
      [buildRecordKey(desired.environment_id), entryBytes],
      [approvalRecordKey, entryBytes],
      [queueRemovalKey(desired.environment_id, otherTopic), entryBytes],
      [queueRemovalKey(desiredFor(43).environment_id, topic), entryBytes],
      [`preview-queue-removals/v1/${foreign}/${topic}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-queue-removals/v0/${desired.environment_id}/${topic}.json`, entryBytes],
      [`preview-queue-removals/v1/${desired.environment_id}/${topic}.json/x`, entryBytes],
      [`preview-queue-removals/v1/${desired.environment_id}/x/${topic}.json`, entryBytes],
      [key, drainBytes],
      [key, encode(entry, 2)],
      [key, new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes])],
      [key, encode(entryFor(desired, otherTopic))],
      [key, encode(entryFor(desired, topic, { after_digest: digest("2") }))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assertRefused(await createQueueRemovalRecord({ ...source, key: target, bytes }), "invalid-input");
    }
    for (const input of [undefined, null, "input"]) assertRefused(await createQueueRemovalRecord(input), "invalid-input");
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // Any head of the PR may be stored; the domain module pins the approved one.
    const olderHead = encode(entryFor(desired, topic, { head_sha: sha("b") }));
    assert.equal((await createQueueRemovalRecord({ ...source, key, bytes: olderHead })).state, "created");
  });

  test("the drain writer and history never reach an intent key", async () => {
    const w = world();
    for (const bytes of [entryBytes, drainBytes]) {
      assertRefused(
        await createDrainRecord({ key, accessToken, request: w.request, authorize: assert.fail, bytes }),
        "invalid-input"
      );
    }
    await assert.rejects(readDrainHistory({ key, accessToken, request: w.request }), { reason: "invalid-input" });
    await assert.rejects(readQueueRemovalHistory({ key: drainKey, accessToken, request: w.request }), {
      reason: "invalid-input",
    });
    for (const target of [undefined, approvalRecordKey, buildRecordKey(desired.environment_id), `${key}.bak`]) {
      await assert.rejects(readQueueRemovalHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readQueueRemovalHistory(undefined), { reason: "invalid-input" });
    assert.equal(w.calls.length, 0);
  });

  test("ordinary creation and replacement cannot target an intent", async () => {
    const w = stored();
    for (const target of [key, queueRemovalKey(desiredFor(43).environment_id, otherTopic)]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: target }, "1700000000000001", entryBytes), {
        reason: "invalid-scope",
      });
      assertRefused(
        await createInitialRecord({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes: entryBytes }),
        "invalid-input"
      );
      assert.equal(await unusedRecordKey({ key: target, accessToken, request: w.request }), false);
    }
    assert.equal(w.calls.length, 0);
  });
});
