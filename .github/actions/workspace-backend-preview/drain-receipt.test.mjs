import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { drainReceiptKey, readDrainReceipt, writeDrainReceipt } from "./drain-receipt.mjs";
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
import { createDrainRecord, createInitialRecord, replaceStoredRecord, unusedRecordKey } from "./record-storage-write.mjs";

const desired = desiredFor();
const key = drainReceiptKey(desired.environment_id);
const receipt = receiptFor(desired);
const receiptBytes = encode(receipt);
const reasons = new Set([
  "invalid-input",
  "unverified",
  "history-present",
  "unauthorized",
  "write-conflict",
  "write-unconfirmed",
]);

const write = (w, overrides = {}) =>
  writeDrainReceipt({
    desired,
    accessToken,
    request: w.request,
    receipt,
    authorize: async () => true,
    ...overrides,
  });

const read = (w, overrides = {}) => readDrainReceipt({ desired, accessToken, request: w.request, ...overrides });

const assertRefused = (result, reason) => {
  assert.deepEqual(result, { state: "refused", reason });
  assert.ok(reasons.has(result.reason));
};

/** A bucket already holding `bytes` as the sole original generation of `key`. */
const stored = (bytes = receiptBytes, objectKey = key, hooks = {}) => {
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

describe("drainReceiptKey", () => {
  test("names one environment's receipt outside every other record and stack prefix", () => {
    assert.equal(key, `preview-drains/v1/${desired.environment_id}.json`);
    assert.notEqual(key, buildRecordKey(desired.environment_id));
  });

  test("refuses anything but an environment ID", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${desired.environment_id}/x`, 42]) {
      assert.throws(() => drainReceiptKey(value), TypeError);
    }
  });
});

describe("writeDrainReceipt", () => {
  test("keeps every upload attempt without retaining journal reads", async () => {
    const attempts = [412, 503];
    const seen = [];
    const w = world({
      recordCalls: false,
      hooks: {
        upload(call) {
          seen.push(call);
          const failure = attempts.shift();
          if (failure) return json(failure, {});
        },
      },
    });
    assert.throws(() => w.calls, /Request history was not recorded/);
    assertRefused(await write(w), "write-conflict");
    assertRefused(await write(w), "write-unconfirmed");
    const created = await write(w);
    assert.equal(created.state, "created");
    const result = await read(w);
    assert.deepEqual(result.receipt, receipt);
    assert.equal(result.generation, created.generation);
    assert.throws(() => w.calls, /Request history was not recorded/);
    assert.equal(seen.length, 3);
    const uploads = w.uploads();
    assert.deepEqual(uploads, seen);
    uploads.pop();
    assert.deepEqual(w.uploads(), seen);
  });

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
    assert.deepEqual(upload.bytes, receiptBytes);
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
  });

  test("a foreign bucket before authorization cannot receive a receipt", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    let asked = false;
    assertRefused(await write(w, { authorize: () => { asked = true; return true; } }), "unverified");
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
  });

  for (const timeCreated of [undefined, "yesterday", "2026-12-16T10:11:12.000Z", "2026-02-31T10:11:12Z"]) {
    test(`metadata without a credible creation time (${timeCreated}) cannot establish a drain`, async () => {
      const w = world({ hooks: { metadata: (_call, entry) =>
        json(200, { bucket, name: key, generation: entry.live.generation, timeCreated }) } });
      assertRefused(await write(w), "write-unconfirmed");
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 1);
    });
  }

  test("stores exactly the canonical JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-drain/v1","repository_id":"${receipt.repository_id}","pr_number":"42",` +
        `"environment_id":"${desired.environment_id}","head_sha":"${sha("a")}","approval_digest":"${digest("1")}",` +
        `"build_generation":"1690000000000001","evidence_digest":"${digest("2")}","workflow_id":"321",` +
        `"run_id":"9001","run_attempt":"1","controller_sha":"${sha("c")}","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("refuses non-canonical, unbound or malformed input without a request or authorization", async () => {
    const reordered = Object.fromEntries(Object.entries(receipt).reverse());
    const { observed_at: _observedAt, ...missing } = receipt;
    const otherDesired = desiredFor(43);
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    const inherited = Object.create(receipt);
    const withGetter = { ...receipt };
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const withSymbol = { ...receipt, [Symbol("extra")]: "x" };
    const hidden = { ...receipt };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const cases = [
      ...[
        { schema: "workspace-preview-drain/v2" },
        { repository_id: "1" },
        { repository_id: 1015951989 },
        { pr_number: "43" },
        { pr_number: 42 },
        { pr_number: "042" },
        { environment_id: otherDesired.environment_id },
        { head_sha: sha("b") },
        { head_sha: sha("A") },
        { head_sha: "a".repeat(39) },
        { approval_digest: digest("A") },
        { approval_digest: digest("1").slice(1) },
        { approval_digest: `sha256:${digest("1")}` },
        { evidence_digest: digest("g") },
        { evidence_digest: undefined },
        { build_generation: "0" },
        { build_generation: "01" },
        { build_generation: 1690000000000001 },
        { workflow_id: "0" },
        { workflow_id: "abc" },
        { run_id: "" },
        { run_attempt: "2" },
        { run_attempt: 1 },
        { controller_sha: sha("C") },
        { controller_sha: sha("c").slice(1) },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: "2026-12-16T10:11:12.3450Z" },
        { observed_at: "" },
        { observed_at: 1765879872345 },
        { extra: "x" },
      ].map((overrides) => ({ receipt: receiptFor(desired, overrides) })),
      { receipt: receiptFor(otherDesired) },
      { receipt: reordered },
      { receipt: missing },
      { receipt: inherited },
      { receipt: withGetter },
      { receipt: withSymbol },
      { receipt: hidden },
      { receipt: JSON.stringify(receipt) },
      { receipt: receiptBytes },
      { receipt: [receipt] },
      { receipt: null },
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
    for (const input of [undefined, null, "input", [receipt]]) {
      assertRefused(await writeDrainReceipt(input), "invalid-input");
    }
  });

  test("bad getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...receipt };
    Object.defineProperty(throwing, "run_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...receipt }, {
      ownKeys: () => {
        throw new Error("detail");
      },
    });
    for (const input of [
      { desired, accessToken, request: w.request, receipt: throwing, authorize: assert.fail },
      { desired, accessToken, request: w.request, receipt: proxy, authorize: assert.fail },
      { accessToken, request: w.request, receipt, authorize: assert.fail, get desired() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writeDrainReceipt(input), { state: "refused", reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
  });

  test("copies desired and receipt before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableReceipt = { ...receipt };
    const pending = write(w, { desired: mutableDesired, receipt: mutableReceipt });
    mutableReceipt.evidence_digest = digest("f");
    mutableDesired.resources.pr_number = "43";
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, receiptBytes);
  });

  for (const [name, history] of [
    ["a live object", { live: { generation: "1600000000000001", bytes: receiptBytes } }],
    ["a replaced noncurrent generation", { noncurrent: [{ generation: "1600000000000001", bytes: receiptBytes }] }],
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

  for (const flag of ["versions", "softDeleted"]) {
    for (const [name, answer] of Object.entries({
      "a page token": () => json(200, { nextPageToken: "page-2" }),
      "a full page": () => json(200, { items: Array.from({ length: 10 }, () => null) }),
      "a forbidden listing": () => json(403, { error: { message: "provider detail" } }),
      "an oversized body": () => json(200, { items: [], pad: "x".repeat(70 * 1024) }),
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
    "another key": () => json(200, { bucket, name: approvalRecordKey, generation: "1700000000000009" }),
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

  test("a lost reply leaves a receipt that cleanup can still read, pinned to its one generation", async () => {
    const w = world({
      hooks: {
        upload: (call, { write: store }) => {
          store(key, call.bytes);
          throw new TypeError("socket hang up");
        },
      },
    });
    assertRefused(await write(w), "write-unconfirmed");
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt: "2026-12-16T10:11:12.529Z", receipt });
    assertRefused(await write(w), "history-present");
    assert.equal(w.uploads().length, 1);
  });

  for (const [name, hooks] of Object.entries({
    "a newer generation after the upload": { afterUpload: ({ write: store }) => store(key, receiptBytes) },
    "a soft-deleted generation after the upload": {
      afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001"),
    },
    "an upload naming a generation the history lacks": {
      upload: () => json(200, { bucket, name: key, generation: "1700000000000099" }),
    },
    "readback metadata naming another generation": {
      metadata: () => json(200, { bucket, name: key, generation: "1700000000000002" }),
    },
    "readback content of another generation": {
      media: (_call, entry) =>
        new Response(entry.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "readback content differing from the upload": {
      media: (_call, entry) =>
        new Response(encode(receipt, 1), { status: 200, headers: { "x-goog-generation": entry.live.generation } }),
    },
    "readback content with a stored encoding": {
      media: (_call, entry) =>
        new Response(entry.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entry.live.generation, "x-goog-stored-content-encoding": "gzip" },
        }),
    },
    "a foreign bucket project on readback": {
      bucket: (() => { let first = true; return () => {
        if (!first) return json(200, { name: bucket, projectNumber: "1" });
        first = false;
      }; })(),
    },
    "a replacement between readback content and listing": {
      media: (_call, entry, { write: store }) => {
        const answer = new Response(entry.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entry.live.generation },
        });
        store(key, receiptBytes);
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

  test("lets exactly one of two concurrent writers create the receipt", async () => {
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
    const results = await Promise.all([
      write(w, { authorize }),
      write(w, { authorize, receipt: receiptFor(desired, { evidence_digest: digest("3") }) }),
    ]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), { state: "refused", reason: "write-conflict" });
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    const winner = results[0].state === "created" ? receipt : receiptFor(desired, { evidence_digest: digest("3") });
    assert.deepEqual((await read(w)).receipt, winner);
  });

  test("keeps two PRs at the same head apart", async () => {
    const w = world();
    const other = desiredFor(43);
    assert.equal(other.version.head_sha, desired.version.head_sha);
    const otherReceipt = receiptFor(other);
    assert.equal((await write(w)).state, "created");
    assert.equal(await read(w, { desired: other }), undefined);
    assertRefused(await write(w, { desired: other }), "invalid-input");
    assert.equal((await write(w, { desired: other, receipt: otherReceipt })).state, "created");
    assert.deepEqual(
      w.uploads().map(({ url }) => url.searchParams.get("name")),
      [key, drainReceiptKey(other.environment_id)]
    );
    assert.deepEqual((await read(w)).receipt, receipt);
    assert.deepEqual((await read(w, { desired: other })).receipt, otherReceipt);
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

describe("readDrainReceipt", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt: "2026-12-16T10:11:12.529Z", receipt });
    assert.deepEqual(Object.keys(found.receipt), Object.keys(receipt));
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing receipt", async () => {
    assert.equal(await read(world()), undefined);
  });

  for (const [name, mutate] of Object.entries({
    "a replaced generation": (w) => w.write(key, receiptBytes),
    "an earlier noncurrent generation": (w) =>
      w.at(key).noncurrent.push({ generation: "1600000000000001", bytes: receiptBytes }),
    "a soft-deleted generation": (w) => w.at(key).softDeleted.push("1600000000000001"),
    "another object under the prefix": (w) => w.write(`${key}.bak`, receiptBytes),
  })) {
    test(`is undefined beside ${name}`, async () => {
      const w = stored();
      mutate(w);
      assert.equal(await read(w), undefined);
    });
  }

  for (const [name, bytes] of Object.entries({
    "indented JSON": encode(receipt, 1),
    "reordered fields": encode(Object.fromEntries(Object.entries(receipt).reverse())),
    "an extra field": encode({ ...receipt, extra: "x" }),
    "a missing field": encode({ ...receipt, observed_at: undefined }),
    "a duplicated field": new TextEncoder().encode(
      new TextDecoder().decode(receiptBytes).replace('"run_id":"9001"', '"run_id":"1","run_id":"9001"')
    ),
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...receiptBytes]),
    "a trailing newline": new Uint8Array([...receiptBytes, 0x0a]),
    "invalid UTF-8": new Uint8Array([0x7b, 0xff, 0x7d]),
    "not JSON": new TextEncoder().encode("not json"),
    "a list": encode([receipt]),
    "an oversized body": encode({ ...receipt, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(receiptFor(desired, { head_sha: sha("b") })),
    "another PR": encode(receiptFor(desiredFor(43))),
    "another schema": encode(receiptFor(desired, { schema: "workspace-preview-drain/v2" })),
    "a second run attempt": encode(receiptFor(desired, { run_attempt: "2" })),
    "an uppercase digest": encode(receiptFor(desired, { evidence_digest: digest("A") })),
    "a non-canonical timestamp": encode(receiptFor(desired, { observed_at: "2026-12-16T10:11:12Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      assert.equal(await read(stored(bytes)), undefined);
    });
  }

  test("is undefined when another PR's receipt sits under this PR's key", async () => {
    assert.equal(await read(stored(encode(receiptFor(desiredFor(43))))), undefined);
  });

  for (const [name, hooks] of Object.entries({
    "a foreign bucket project": { bucket: () => json(200, { name: bucket, projectNumber: "1" }) },
    "metadata of another key": { metadata: () => json(200, { bucket, name: approvalRecordKey, generation: "1700000000000001" }) },
    "content of another generation": {
      media: (_call, entry) =>
        new Response(entry.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "a replacement between metadata and content": {
      metadata: (_call, _entry, { write: store }) => {
        const answer = json(200, { bucket, name: key, generation: "1700000000000001" });
        store(key, receiptBytes);
        return answer;
      },
    },
    "a replacement between content and listing": {
      media: (_call, entry, { write: store }) => {
        const answer = new Response(entry.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": entry.live.generation },
        });
        store(key, receiptBytes);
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
      w.write(key, receiptBytes);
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
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await readDrainReceipt(input), undefined);
    assert.equal(
      await readDrainReceipt({ accessToken, request: w.request, get desired() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("is undefined for a receipt of an older head of the same PR", async () => {
    const w = stored();
    assert.equal(await read(w, { desired: desiredFor(42, sha("b")) }), undefined);
    assert.equal(w.uploads().length, 0);
  });

  test("returns a fresh copy each time", async () => {
    const w = stored();
    const first = await read(w);
    first.receipt.run_id = "1";
    assert.deepEqual((await read(w)).receipt, receipt);
  });
});

describe("existing record writers stay closed to drain receipts", () => {
  test("ordinary replacement cannot target a drain receipt", async () => {
    const w = stored();
    for (const target of [key, drainReceiptKey(desiredFor(43).environment_id), "preview-drains/v1/anything.json"]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: target }, "1700000000000001", receiptBytes), {
        reason: "invalid-scope",
      });
    }
    assert.equal(w.calls.length, 0);
  });

  test("the initial record whitelist still refuses drain keys and bytes", async () => {
    const w = world();
    for (const bytes of [receiptBytes, encode({ schema: "workspace-preview-approvals/v1" })]) {
      assert.deepEqual(
        await createInitialRecord({ key, accessToken, request: w.request, authorize: async () => true, bytes }),
        { state: "refused", reason: "invalid-input" }
      );
    }
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});

test("the storage boundary also requires the full canonical record before authorization", async () => {
  const w = world();
  let asked = false;
  const source = { key, request: w.request, accessToken, authorize: () => { asked = true; return true; } };
  for (const fields of [
    { environment_id: desiredFor(43).environment_id }, { pr_number: "43" },
    { run_attempt: "2" }, { build_generation: "0008" }, { run_id: "1.5" },
    { controller_sha: "main" }, { evidence_digest: "0" }, { head_sha: "feature" },
    { approval_digest: digest("a").toUpperCase() }, { observed_at: "2026-02-29T00:00:00.000Z" },
  ]) {
    assertRefused(await createDrainRecord({ ...source, bytes: encode({ ...receipt, ...fields }) }), "invalid-input");
  }
  for (const bytes of [encode(receipt, 2), new Uint8Array([0xef, 0xbb, 0xbf, ...receiptBytes])]) {
    assertRefused(await createDrainRecord({ ...source, bytes }), "invalid-input");
  }
  assert.equal(asked, false);
  assert.equal(w.calls.length, 0);
});

test("normal replacement stays within the approval and build namespaces and uses one snapshot of each property", async () => {
  const w = world();
  const generation = w.write(key);
  for (const name of ["preview-drains/v2/anything", "another/record", approvalRecordKey + "/1", buildRecordKey(desired.environment_id) + "trailing"]) {
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: name }, generation, receiptBytes), {reason: "invalid-scope"});
  }
  assert.equal(w.calls.length, 0);
  let reads = 0;
  const mutable = { bucket, get key() { return ++reads > 2 ? key : approvalRecordKey; } };
  await assert.rejects(replaceStoredRecord(w.request, accessToken, mutable, generation, receiptBytes), {reason: "write-conflict"});
  assert.equal(reads, 1);
  assert.equal(w.uploads()[0].url.searchParams.get("name"), approvalRecordKey);
});
