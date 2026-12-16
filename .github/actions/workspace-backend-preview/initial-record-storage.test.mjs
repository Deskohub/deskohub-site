import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewEnvironmentId,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey, maxApprovalRecordBytes } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { createInitialRecord, unusedRecordKey, replaceStoredRecord } from "./record-storage-write.mjs";
import { repositoryId } from "./target.mjs";

// A synthetic Cloud Storage. Every value is a stub; nothing here reaches a
// real bucket or the network.
const accessToken = "stub-access-token";
const bucket = previewEnvironmentState.bucket;
const listBase = `https://storage.googleapis.com/storage/v1/b/${bucket}/o`;
const uploadBase = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`;
const buildKey = buildRecordKey(previewEnvironmentId({ repositoryId, prNumber: 42 }));
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const emptyRecord = { schema: "workspace-preview-approvals/v1", repository_id: String(repositoryId), approvals: [] };
const recordBytes = encode(emptyRecord);
const idle = {
  schema: "workspace-preview-build/v1",
  repository_id: String(repositoryId),
  environment_id: previewEnvironmentId({ repositoryId, prNumber: 42 }),
  pr_number: "42",
  workflow_id: "321",
  owner: null,
};
const reasons = new Set([
  "invalid-input",
  "unverified",
  "history-present",
  "unauthorized",
  "write-conflict",
  "write-unconfirmed",
]);

const json = (status, body) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * One bucket with versioning and soft delete. Each key keeps its live
 * generation, its noncurrent generations and its soft-deleted ones. Hooks let
 * a test replace a listing or an upload, or change the bucket after an upload.
 */
const world = ({ objects = {}, hooks = {} } = {}) => {
  let next = 1700000000000001n;
  const state = new Map();
  for (const [key, history] of Object.entries(objects)) {
    state.set(key, { live: undefined, noncurrent: [], softDeleted: [], ...history });
  }
  const at = (key) => {
    if (!state.has(key)) state.set(key, { live: undefined, noncurrent: [], softDeleted: [] });
    return state.get(key);
  };
  const calls = [];
  const write = (key) => {
    const entry = at(key);
    if (entry.live) entry.noncurrent.push(entry.live);
    entry.live = String(next++);
    return entry.live;
  };
  const request = async (url, init) => {
    const call = { url: new URL(url), init, bytes: init.body && new Uint8Array(init.body) };
    calls.push(call);
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(init.signal instanceof AbortSignal);
    const { searchParams } = call.url;
    if (url.startsWith(`${listBase}?`)) {
      assert.equal(init.method, "GET");
      const flag = searchParams.has("versions") ? "versions" : "softDeleted";
      const replaced = await hooks.list?.(flag, call);
      if (replaced) return replaced;
      const items = [];
      for (const [name, entry] of state) {
        if (!name.startsWith(searchParams.get("prefix"))) continue;
        const generations =
          flag === "versions"
            ? [...entry.noncurrent, ...(entry.live ? [entry.live] : [])]
            : entry.softDeleted;
        for (const generation of generations) items.push({ bucket, name, generation });
      }
      return json(200, items.length ? { items } : {});
    }
    if (url.startsWith(`${uploadBase}?`)) {
      assert.equal(init.method, "POST");
      const replaced = await hooks.upload?.(call);
      if (replaced) return replaced;
      const key = searchParams.get("name");
      const precondition = searchParams.get("ifGenerationMatch");
      if ((at(key).live ?? "0") !== precondition) return json(412, { error: { message: "provider detail" } });
      const generation = write(key);
      await hooks.afterUpload?.({ key, generation, write, at });
      return json(200, { bucket, name: key, generation });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { request, calls, at, write };
};

const create = (w, overrides = {}) =>
  createInitialRecord({
    key: approvalRecordKey,
    accessToken,
    request: w.request,
    authorize: async () => true,
    bytes: recordBytes,
    ...overrides,
  });

const assertRefused = (result, reason) => {
  assert.deepEqual(result, { state: "refused", reason });
  assert.ok(reasons.has(result.reason));
};

const uploads = (w) => w.calls.filter(({ url }) => url.href.startsWith(uploadBase));

describe("createInitialRecord", () => {
  test("stores the first generation after two empty histories, then proves only it", async () => {
    const w = world();
    let authorizedAt;
    const result = await create(w, {
      authorize: async () => {
        authorizedAt = w.calls.length;
        return true;
      },
    });
    assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
    assert.equal(authorizedAt, 2);

    const shapes = w.calls.map(({ url, init }) => `${init.method} ${url.origin}${url.pathname}`);
    assert.deepEqual(shapes, [
      `GET ${listBase}`,
      `GET ${listBase}`,
      `POST ${uploadBase}`,
      `GET ${listBase}`,
      `GET ${listBase}`,
    ]);
    for (const [index, flag] of [[0, "versions"], [1, "softDeleted"], [3, "versions"], [4, "softDeleted"]]) {
      assert.deepEqual(Object.fromEntries(w.calls[index].url.searchParams), {
        prefix: approvalRecordKey,
        [flag]: "true",
        maxResults: "10",
        projection: "noAcl",
        fields: "items(bucket,name,generation),nextPageToken",
      });
    }
    const [upload] = uploads(w);
    assert.deepEqual(Object.fromEntries(upload.url.searchParams), {
      uploadType: "media",
      name: approvalRecordKey,
      ifGenerationMatch: "0",
      fields: "bucket,name,generation",
    });
    assert.equal(upload.init.headers["Content-Type"], "application/json");
    assert.deepEqual(upload.bytes, recordBytes);
  });

  test("accepts a canonical build record key of this repository", async () => {
    const w = world();
    const result = await create(w, { key: buildKey, bytes: encode(idle) });
    assert.equal(result.state, "created");
    assert.equal(uploads(w)[0].url.searchParams.get("name"), buildKey);
  });

  test("refuses every other key without a request", async () => {
    const otherRepository = buildRecordKey(previewEnvironmentId({ repositoryId: 1, prNumber: 42 }));
    for (const key of [
      otherRepository,
      "preview-approvals/v1/1.json",
      `${approvalRecordKey}.tmp`,
      buildKey.replace("-42.json", "-042.json"),
      buildKey.replace("preview-builds/v1/", "preview-builds/v2/"),
      buildKey.replace(".json", ""),
      `/${approvalRecordKey}`,
      "",
      undefined,
      { toString: () => approvalRecordKey },
    ]) {
      const w = world();
      assertRefused(await create(w, { key }), "invalid-input");
      assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
      assert.equal(w.calls.length, 0);
    }
  });

  test("refuses malformed input without a request or authorization", async () => {
    const tooLargeBuild = encode({ pad: "x".repeat(4 * 1024) });
    const tooLargeApproval = encode({ pad: "x".repeat(maxApprovalRecordBytes) });
    const cases = [
      { bytes: encode({ ...emptyRecord, approvals: [{}] }) },
      { bytes: encode({ ...emptyRecord, extra: true }) },
      { key: buildKey, bytes: new TextEncoder().encode(JSON.stringify(idle, null, 1)) },
      { key: buildKey, bytes: encode({ owner: null, ...idle }) },
      { key: buildKey, bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...encode(idle)]) },
      { bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...recordBytes]) },
      { bytes: encode(idle) },
      { key: buildKey, bytes: recordBytes },
      { key: buildKey, bytes: encode({ ...idle, pr_number: "43" }) },
      { key: buildKey, bytes: encode({ ...idle, workflow_id: "0" }) },
      { key: buildKey, bytes: encode({ ...idle, owner: {
        run_id: "15", run_attempt: "1", workflow_sha: "a".repeat(40), head_sha: "b".repeat(40),
      } }) },
      { bytes: undefined },
      { bytes: "{}" },
      { bytes: [123, 125] },
      { bytes: new Uint8Array() },
      { bytes: new TextEncoder().encode("not json") },
      { bytes: encode([1]) },
      { bytes: encode(null) },
      { bytes: new Uint8Array([0x7b, 0xff, 0x7d]) },
      { bytes: tooLargeApproval },
      { key: buildKey, bytes: tooLargeBuild },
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
      assertRefused(await create(w, { authorize, ...overrides }), "invalid-input");
      assert.equal(w.calls.length, 0);
      assert.equal(asked, false);
    }
    for (const input of [undefined, null, "input", [approvalRecordKey]]) {
      assertRefused(await createInitialRecord(input), "invalid-input");
    }
  });

  test("bad getters refuse safely even before the first history read", async () => {
    const w = world();
    const input = {
      accessToken, request: w.request, bytes: recordBytes, authorize: assert.fail,
      get key() { throw new Error("untrusted detail"); },
    };
    assert.equal(await unusedRecordKey(input), false);
    assert.deepEqual(await createInitialRecord(input), { state: "refused", reason: "invalid-input" });
    assert.equal(w.calls.length, 0);
  });

  test("snapshots the bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(recordBytes);
    const pending = create(w, { bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(uploads(w)[0].bytes, recordBytes);
  });

  for (const [name, history] of [
    ["a live object", { live: "1600000000000001" }],
    ["a stale noncurrent generation", { noncurrent: ["1600000000000001"] }],
    ["a soft-deleted generation", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`refuses a key with ${name}`, async () => {
      const w = world({ objects: { [approvalRecordKey]: history } });
      let asked = false;
      const result = await create(w, {
        authorize: async () => {
          asked = true;
          return true;
        },
      });
      assertRefused(result, "history-present");
      assert.equal(asked, false);
      assert.equal(uploads(w).length, 0);
      assert.equal(await unusedRecordKey({ key: approvalRecordKey, accessToken, request: w.request }), false);
    });
  }

  test("refuses another object under the same prefix", async () => {
    const w = world({ objects: { [`${approvalRecordKey}.bak`]: { softDeleted: ["1600000000000001"] } } });
    assertRefused(await create(w), "history-present");
    assert.equal(uploads(w).length, 0);
  });

  const listingFailures = {
    "a page token": () => json(200, { nextPageToken: "page-2" }),
    "items with a page token": () =>
      json(200, { items: [], nextPageToken: "page-2" }),
    "a delimiter prefix field": () => json(200, { prefixes: [] }),
    "an extra item field": () =>
      json(200, { items: [{ bucket, name: approvalRecordKey, generation: "1", size: "2" }] }),
    "a malformed generation": () =>
      json(200, { items: [{ bucket, name: approvalRecordKey, generation: 1 }] }),
    "a full page": () =>
      json(200, { items: Array.from({ length: 10 }, () => null) }),
    "items that are not a list": () => json(200, { items: {} }),
    "a body that is not an object": () => json(200, []),
    "a body that is not JSON": () => json(200, "<html>"),
    "an oversized body": () => json(200, { items: [], pad: "x".repeat(70 * 1024) }),
    "a missing bucket": () => json(404, { error: { code: 404 } }),
    "a forbidden listing": () => json(403, { error: { message: "provider detail" } }),
    "a redirect": () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
    "a transport failure": () => {
      throw new TypeError("network detail");
    },
    "a non-Response answer": () => ({ status: 200, json: async () => ({}) }),
  };

  for (const flag of ["versions", "softDeleted"]) {
    for (const [name, answer] of Object.entries(listingFailures)) {
      test(`refuses when the ${flag} listing returns ${name}`, async () => {
        const w = world({ hooks: { list: (listed) => (listed === flag ? answer() : undefined) } });
        const result = await create(w);
        assert.equal(result.state, "refused");
        assert.ok(["unverified", "history-present"].includes(result.reason));
        assert.equal(uploads(w).length, 0);
        assert.equal(await unusedRecordKey({ key: approvalRecordKey, accessToken, request: w.request }), false);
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
      assertRefused(await create(w, { authorize }), "unauthorized");
      assert.equal(uploads(w).length, 0);
      assert.equal(w.calls.length, 2);
    });
  }

  test("asks authority only after both histories are proven empty", async () => {
    const w = world({ hooks: { list: (flag) => (flag === "softDeleted" ? json(500, {}) : undefined) } });
    let asked = false;
    await create(w, {
      authorize: async () => {
        asked = true;
        return true;
      },
    });
    assert.equal(asked, false);
  });

  test("lets exactly one of two concurrent first writes win", async () => {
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
    const results = await Promise.all([create(w, { authorize }), create(w, { authorize })]);
    assert.deepEqual(
      results.map((result) => result.state).sort(),
      ["created", "refused"]
    );
    assert.deepEqual(results.find((result) => result.state === "refused"), {
      state: "refused",
      reason: "write-conflict",
    });
    assert.equal(uploads(w).length, 2);
    assert.ok(uploads(w).every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
  });

  test("reports a precondition failure as a conflict and does not retry", async () => {
    const w = world({ hooks: { upload: () => json(412, { error: { message: "provider detail" } }) } });
    assertRefused(await create(w), "write-conflict");
    assert.equal(uploads(w).length, 1);
    assert.equal(w.calls.length, 3);
  });

  for (const [name, answer] of Object.entries({
    "a server error": () => json(503, { error: { message: "provider detail" } }),
    "a transport failure": () => {
      throw new TypeError("network detail");
    },
    "generation zero": () => json(200, { bucket, name: approvalRecordKey, generation: "0" }),
    "another key": () => json(200, { bucket, name: buildKey, generation: "1700000000000009" }),
    "another bucket": () => json(200, { bucket: "other", name: approvalRecordKey, generation: "1700000000000009" }),
    "a body that is not JSON": () => json(200, "ok"),
  })) {
    test(`refuses an upload answering ${name} without a retry`, async () => {
      const w = world({ hooks: { upload: answer } });
      assertRefused(await create(w), "write-unconfirmed");
      assert.equal(uploads(w).length, 1);
      assert.equal(w.calls.length, 3);
    });
  }

  for (const [name, afterUpload] of Object.entries({
    "a newer generation": ({ key, write }) => {
      write(key);
    },
    "a soft-deleted generation": ({ key, at }) => {
      at(key).softDeleted.push("1600000000000001");
    },
    "an earlier noncurrent generation": ({ key, at }) => {
      at(key).noncurrent.push("1600000000000001");
    },
    "a deleted object": ({ key, at }) => {
      const entry = at(key);
      entry.softDeleted.push(entry.live);
      entry.live = undefined;
    },
  })) {
    test(`refuses when the history shows ${name} after the upload`, async () => {
      const w = world({ hooks: { afterUpload } });
      assertRefused(await create(w), "write-unconfirmed");
    });
  }

  test("refuses when the upload names a generation the history does not hold", async () => {
    const w = world({
      hooks: {
        upload: () => json(200, { bucket, name: approvalRecordKey, generation: "1700000000000099" }),
      },
    });
    assertRefused(await create(w), "write-unconfirmed");
  });

  test("refuses when a confirming listing cannot be read", async () => {
    for (const flag of ["versions", "softDeleted"]) {
      let uploaded = false;
      const w = world({
        hooks: {
          afterUpload: () => {
            uploaded = true;
          },
          list: (listed) => (uploaded && listed === flag ? json(200, { nextPageToken: "page-2" }) : undefined),
        },
      });
      assertRefused(await create(w), "write-unconfirmed");
    }
  });

  test("never returns provider data or credentials", async () => {
    const leaky = world({
      hooks: { upload: () => json(503, { error: { message: `provider detail ${accessToken}` } }) },
    });
    const result = await create(leaky);
    assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
    assert.doesNotMatch(JSON.stringify(result), /provider|stub-access-token/);
  });
});

describe("unusedRecordKey", () => {
  test("is true only for an exact key with two empty histories", async () => {
    const w = world();
    assert.equal(await unusedRecordKey({ key: approvalRecordKey, accessToken, request: w.request }), true);
    assert.equal(await unusedRecordKey({ key: buildKey, accessToken, request: w.request }), true);
    assert.equal(w.calls.length, 4);
    assert.equal(uploads(w).length, 0);
  });

  test("is false for bad input and never needs a default request", async () => {
    for (const input of [
      undefined,
      { key: approvalRecordKey, accessToken },
      { key: approvalRecordKey, request: world().request },
      { key: approvalRecordKey, accessToken: "bad token", request: world().request },
    ]) {
      assert.equal(await unusedRecordKey(input), false);
    }
  });
});

describe("record-storage-write", () => {
  const scope = { bucket, key: approvalRecordKey };

  test("replacement still requires a positive live generation", async () => {
    for (const generation of ["0", "", "01", 1, undefined]) {
      const w = world();
      await assert.rejects(replaceStoredRecord(w.request, accessToken, scope, generation, recordBytes), {
        reason: "invalid-scope",
      });
      assert.equal(w.calls.length, 0);
    }
  });

  test("replacement still uploads over the given generation", async () => {
    const w = world({ objects: { [approvalRecordKey]: { live: "1600000000000001" } } });
    const written = await replaceStoredRecord(w.request, accessToken, scope, "1600000000000001", recordBytes);
    assert.equal(written, "1700000000000001");
    assert.equal(uploads(w)[0].url.searchParams.get("ifGenerationMatch"), "1600000000000001");
    await assert.rejects(replaceStoredRecord(w.request, accessToken, scope, "1600000000000001", recordBytes), {
      reason: "write-conflict",
    });
  });

  test("replacement refuses an answer naming the replaced generation", async () => {
    const w = world({
      hooks: { upload: () => json(200, { bucket, name: approvalRecordKey, generation: "1600000000000001" }) },
    });
    await assert.rejects(replaceStoredRecord(w.request, accessToken, scope, "1600000000000001", recordBytes), {
      reason: "write-unconfirmed",
    });
  });

  test("a foreign bucket cannot be used for replacement", async () => {
    const w = world();
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { ...scope, bucket: "other" }, "1", recordBytes), {
      reason: "invalid-scope",
    });
    assert.equal(w.calls.length, 0);
  });
});
