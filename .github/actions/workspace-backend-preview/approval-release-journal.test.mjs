import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import {
  approvalReleaseKey,
  readApprovalRelease,
  unusedApprovalRelease,
  writeApprovalRelease,
} from "./approval-release-journal.mjs";
import { environmentFor, releaseFor } from "./approval-release.test-utils.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentPlanKey } from "./deployment-retirement-record.mjs";
import {
  accessToken,
  bucket,
  desiredFor,
  encode,
  json,
  listBase,
  receiptFor,
  sha,
  storageBase,
  uploadBase,
  world,
} from "./drain-receipt.test-utils.mjs";
import { drainReceiptKey } from "./drain-record.mjs";
import {
  createApprovalReleaseRecord,
  createDeploymentPlanRecord,
  createDrainRecord,
  createInitialRecord,
  createRetirementRecord,
  readApprovalReleaseHistory,
  readDeploymentPlanHistory,
  replaceStoredRecord,
  unusedRecordKey,
} from "./record-storage-write.mjs";

const prNumber = "42";
const headSha = sha("a");
const key = approvalReleaseKey(environmentFor(prNumber));
const siblingKey = approvalReleaseKey(environmentFor("43"));
const createdAt = "2026-12-16T10:11:12.529Z";
const release = releaseFor();
const bytes = encode(release);

const source = (w) => ({ prNumber, headSha, accessToken, request: w.request });
const write = (w, overrides = {}) =>
  writeApprovalRelease({ ...source(w), entry: release, authorize: async () => true, ...overrides });
const read = (w, overrides = {}) => readApprovalRelease({ ...source(w), ...overrides });
const unused = (w, overrides = {}) => unusedApprovalRelease({ ...source(w), ...overrides });
const refused = (reason) => ({ state: "refused", reason });

const stored = (target, value) => {
  const w = world();
  w.write(target, value);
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

const lostReply = (call, { write: store }) => {
  store(key, call.bytes);
  throw new TypeError("socket hang up");
};

describe("writeApprovalRelease", () => {
  test("checks history and project, then authorizes once, uploads once and reads the release back pinned", async () => {
    const w = world();
    const asked = [];
    const result = await write(w, { authorize: async () => (asked.push(shapes(w)), true) });
    assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
    assert.deepEqual(asked, [["list versions", "list softDeleted", "bucket"]]);
    assert.deepEqual(shapes(w).slice(3), [
      "POST upload", "list versions", "list softDeleted", "bucket", "metadata", "media", "list versions", "list softDeleted",
    ]);
    const [upload] = w.uploads();
    assert.equal(upload.url.searchParams.get("name"), key);
    assert.equal(upload.url.searchParams.get("ifGenerationMatch"), "0");
    assert.deepEqual(upload.bytes, bytes);
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry: release });
    assert.equal(await unused(w), false);
    // The sibling PR's release is untouched.
    assert.equal(await unused(w, { prNumber: "43" }), true);
    assert.equal(await read(w, { prNumber: "43" }), undefined);
  });

  test("authorizes only a literal true", async () => {
    for (const authorize of [async () => "true", async () => 1, async () => ({}), async () => false,
      async () => { throw new Error("detail"); }]) {
      const w = world();
      assert.deepEqual(await write(w, { authorize }), refused("unauthorized"));
      assert.equal(w.uploads().length, 0);
    }
    // A synchronous literal true is still a literal true.
    assert.equal((await write(world(), { authorize: () => true })).state, "created");
  });

  test("derives the key from the PR alone and ignores any supplied key, target, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: buildRecordKey(environmentFor(prNumber)), bucket: "other-bucket", environmentId: environmentFor("43"),
      desired: desiredFor(43), ref: "refs/heads/main", url: "https://storage.googleapis.com/x", target: { limit: 1 },
    });
    assert.equal(result.state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
    assert.ok(w.calls.every(({ url }) => url.pathname.includes(`/b/${bucket}/`) || url.pathname.endsWith(`/b/${bucket}`)));
  });

  test("refuses bad input, another scope or a non-canonical entry without a request or authorization", async () => {
    const cases = [
      { prNumber: 42 }, { prNumber: "042" }, { prNumber: "0" }, { prNumber: "" }, { prNumber: "1234567890" },
      { prNumber: { toString: () => "42" } }, { prNumber: undefined },
      { headSha: sha("A") }, { headSha: "a".repeat(39) }, { headSha: undefined }, { headSha: { toString: () => headSha } },
      { headSha: sha("b") }, { prNumber: "43" },
      { accessToken: "bad token\n" }, { request: "fetch" }, { authorize: true },
      { entry: releaseFor("43") }, { entry: releaseFor("42", { head_sha: sha("b") }) },
      { entry: releaseFor("42", { head_ref: "main" }) }, { entry: releaseFor("42", { run_attempt: "2" }) },
      { entry: { ...release, url: "https://x.vercel.app" } }, { entry: receiptFor(desiredFor()) },
      { entry: JSON.stringify(release) }, { entry: undefined },
    ];
    for (const overrides of cases) {
      const w = world();
      assert.deepEqual(await write(w, { authorize: assert.fail, ...overrides }), refused("invalid-input"),
        JSON.stringify(overrides));
      assert.equal(w.calls.length, 0);
    }
    for (const input of [undefined, null, "input", [release]]) {
      assert.deepEqual(await writeApprovalRelease(input), refused("invalid-input"));
    }
    const w = world();
    assert.deepEqual(await writeApprovalRelease({ ...source(w), entry: release, authorize: assert.fail,
      get prNumber() { throw new Error("detail"); } }), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("copies its whole input before the first await", async () => {
    const w = world();
    const input = { ...source(w), entry: releaseFor(), authorize: async () => true };
    const pending = writeApprovalRelease(input);
    input.entry.cleanup_digest = "f".repeat(64);
    input.prNumber = "43";
    input.headSha = sha("b");
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, bytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  for (const [name, history] of [
    ["a live release", { live: { generation: "1600000000000001", bytes } }],
    ["a replaced noncurrent release", { noncurrent: [{ generation: "1600000000000001", bytes }] }],
    ["a soft-deleted release", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single release: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      assert.deepEqual(await write(w, { authorize: assert.fail }), refused("history-present"));
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("a release of an older head still holds the key", async () => {
    const w = stored(key, encode(releaseFor("42", { head_sha: sha("b") })));
    assert.equal(await read(w), undefined);
    assert.equal((await read(w, { headSha: sha("b") }))?.entry.head_sha, sha("b"));
    assert.deepEqual(await write(w, { authorize: assert.fail }), refused("history-present"));
  });

  test("a lost reply is never replayed and leaves a release a later operator can verify", async () => {
    const w = world({ hooks: { upload: lostReply } });
    let asked = 0;
    assert.deepEqual(await write(w, { authorize: async () => ++asked > 0 }), refused("write-unconfirmed"));
    assert.equal(asked, 1);
    assert.equal(w.uploads().length, 1);
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry: release });
    assert.deepEqual(await write(w), refused("history-present"));
    assert.equal(w.uploads().length, 1);
  });

  test("a foreign bucket, a 412 or a soft delete after the upload is never confirmed", async () => {
    const foreign = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    assert.deepEqual(await write(foreign, { authorize: assert.fail }), refused("unverified"));
    assert.equal(foreign.uploads().length, 0);
    assert.equal(await unused(foreign), false);
    const conflict = world({ hooks: { upload: () => json(412, {}) } });
    assert.deepEqual(await write(conflict), refused("write-conflict"));
    const deleted = world({ hooks: { afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001") } });
    assert.deepEqual(await write(deleted), refused("write-unconfirmed"));
  });

  test("lets exactly one of two concurrent writers create the release", async () => {
    const w = world();
    let release_;
    const gate = new Promise((resolve) => (release_ = resolve));
    let waiting = 0;
    const authorize = async () => {
      if (++waiting === 2) release_();
      await gate;
      return true;
    };
    const rival = releaseFor("42", { cleanup_digest: "4".repeat(64) });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.ok(results.some((result) => result.reason === "write-conflict"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? release : rival);
  });

  test("never returns provider data or credentials", async () => {
    for (const hooks of [
      { upload: () => json(503, { error: { message: `provider detail ${accessToken}` } }) },
      { list: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
    ]) {
      const result = await write(world({ hooks }));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
      assert.doesNotMatch(JSON.stringify(result), /provider|stub-access-token/);
    }
  });
});

describe("readApprovalRelease", () => {
  for (const [name, bytesAt] of [
    ["a release of the sibling PR", encode(releaseFor("43"))],
    ["indented JSON", encode(release, 1)],
    ["a byte order mark", new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])],
    ["an oversized release", encode({ ...release, observed_at: "x".repeat(5 * 1024) })],
    ["a release observed after the bucket created it", encode(releaseFor("42", { observed_at: "2026-12-16T10:11:12.530Z" }))],
    ["another kind of record", encode(receiptFor(desiredFor()))],
    ["a reserved head ref", encode(releaseFor("42", { head_ref: "main" }))],
  ]) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(key, bytesAt);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  for (const [name, mutate] of Object.entries({
    "a replaced generation": (w) => w.write(key, bytes),
    "a soft-deleted generation": (w) => w.at(key).softDeleted.push("1600000000000001"),
    "another object under the prefix": (w) => w.write(`${key}.bak`, bytes),
  })) {
    test(`is undefined beside ${name}`, async () => {
      const w = stored(key, bytes);
      mutate(w);
      assert.equal(await read(w), undefined);
    });
  }

  test("a sibling PR's release is never read as this PR's", async () => {
    const w = stored(siblingKey, encode(releaseFor("43")));
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), true);
    assert.deepEqual((await read(w, { prNumber: "43" }))?.entry, releaseFor("43"));
  });

  test("is undefined or false for bad input, without a request", async () => {
    const w = stored(key, bytes);
    for (const overrides of [{ prNumber: 42 }, { prNumber: "042" }, { headSha: sha("A") }, { headSha: undefined },
      { accessToken: 42 }, { request: undefined }]) {
      assert.equal(await read(w, overrides), undefined);
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) {
      assert.equal(await readApprovalRelease(input), undefined);
      assert.equal(await unusedApprovalRelease(input), false);
    }
    assert.equal(w.calls.length, 0);
  });

  test("returns a fresh copy each time", async () => {
    const w = stored(key, bytes);
    (await read(w)).entry.cleanup_digest = "f".repeat(64);
    assert.deepEqual((await read(w)).entry, release);
  });
});

describe("storage keeps approval releases apart from every other record", () => {
  const environmentId = environmentFor(prNumber);

  test("the release writer reaches only canonical releases at their own key", async () => {
    const w = world();
    const direct = { request: w.request, accessToken, authorize: assert.fail };
    const plan = encode(receiptFor(desiredFor()));
    for (const [create, target, value] of [
      [createApprovalReleaseRecord, key, plan],
      [createApprovalReleaseRecord, key, encode(release, 1)],
      [createApprovalReleaseRecord, key, encode(releaseFor("43"))],
      [createApprovalReleaseRecord, siblingKey, bytes],
      [createApprovalReleaseRecord, "preview-approval-releases/v1/wp-000000-42.json",
        encode({ ...release, environment_id: "wp-000000-42" })],
      [createApprovalReleaseRecord, `preview-approval-releases/v0/${environmentId}.json`, bytes],
      [createApprovalReleaseRecord, `${key}/x`, bytes],
      [createApprovalReleaseRecord, approvalRecordKey, bytes],
      [createApprovalReleaseRecord, buildRecordKey(environmentId), bytes],
      [createApprovalReleaseRecord, drainReceiptKey(environmentId), bytes],
      [createApprovalReleaseRecord, deploymentPlanKey(environmentId), bytes],
      [createApprovalReleaseRecord, undefined, bytes],
      [createApprovalReleaseRecord, key, new Uint8Array(5 * 1024)],
      [createDrainRecord, key, bytes],
      [createRetirementRecord, key, bytes],
      [createDeploymentPlanRecord, key, bytes],
      [createInitialRecord, key, bytes],
      [createInitialRecord, approvalRecordKey, bytes],
    ]) {
      assert.deepEqual(await create({ ...direct, key: target, bytes: value }), refused("invalid-input"));
    }
    assert.equal(w.calls.length, 0);
    // Any head of the PR may be stored; the journal pins the approved one.
    const olderHead = encode(releaseFor("42", { head_sha: sha("b") }));
    assert.equal((await createApprovalReleaseRecord({ ...direct, authorize: () => true, key, bytes: olderHead })).state,
      "created");
  });

  test("histories, ordinary creation and replacement never reach a release or the approval ledger", async () => {
    const w = world();
    for (const [readHistory, target] of [
      [readApprovalReleaseHistory, approvalRecordKey],
      [readApprovalReleaseHistory, buildRecordKey(environmentId)],
      [readApprovalReleaseHistory, `${key}.bak`],
      [readDeploymentPlanHistory, key],
    ]) {
      await assert.rejects(readHistory({ key: target, accessToken, request: w.request }), { reason: "invalid-input" });
    }
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", bytes), {
      reason: "invalid-scope",
    });
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
