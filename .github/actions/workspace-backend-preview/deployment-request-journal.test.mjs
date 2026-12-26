import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import {
  deploymentRequestKey,
  deploymentRequestSchema,
  readDeploymentRequest,
  unusedDeploymentRequest,
  writeDeploymentRequest,
} from "./deployment-request-journal.mjs";
import { requestedFor, requestedHead, requestFor } from "./deployment-request-journal.test-utils.mjs";
import { parseDeploymentRequestKey } from "./deployment-request-record.mjs";
import { deploymentPlanKey, deploymentRemovalKey } from "./deployment-retirement-record.mjs";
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
import { previewChangeKey } from "./preview-change-journal.mjs";
import { changeFor } from "./preview-change-journal.test-utils.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const { createDeploymentRequestRecord, readDeploymentRequestHistory, replaceStoredRecord, unusedRecordKey } = storage;

const desired = requestedFor();
const environmentId = desired.environment_id;
const otherHead = sha("a");
const key = deploymentRequestKey(environmentId, requestedHead);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = requestFor(desired);
const entryBytes = encode(entry);

const write = (w, overrides = {}) =>
  writeDeploymentRequest({ desired, accessToken, request: w.request, entry, authorize: async () => true, ...overrides });
const read = (w, overrides = {}) => readDeploymentRequest({ desired, accessToken, request: w.request, ...overrides });
const unused = (w, overrides = {}) => unusedDeploymentRequest({ desired, accessToken, request: w.request, ...overrides });
const refused = (reason) => ({ state: "refused", reason });

/** A bucket already holding `bytes` as the sole original generation of `objectKey`. */
const stored = (bytes = entryBytes, objectKey = key) => {
  const w = world();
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

const media = (entryState, generation = entryState.live.generation, bytes = entryState.live.bytes) =>
  new Response(bytes, { status: 200, headers: { "x-goog-generation": generation } });

// One valid key of every other write-once and ordinary record kind.
const otherKeys = [
  approvalRecordKey,
  buildRecordKey(environmentId),
  drainReceiptKey(environmentId),
  drainConfirmationKey(environmentId),
  approvalReleaseKey(environmentId),
  deploymentPlanKey(environmentId),
  deploymentRemovalKey(environmentId, "dpl_outgoing42"),
  queueRemovalKey(environmentId, "workspace-paid-fulfillment"),
  retirementKey(environmentId, imageRepositoryStepId, "intent"),
  previewChangeKey(environmentId, requestedHead),
  rolloutProgressKey(environmentId, requestedHead, "image"),
];

describe("deploymentRequestKey", () => {
  test("names one requested head of one environment outside every other record and stack prefix", () => {
    assert.equal(deploymentRequestSchema, "workspace-preview-deployment-request/v1");
    assert.equal(key, `preview-deployment-requests/v1/${environmentId}/${requestedHead}.json`);
    const keys = [key, deploymentRequestKey(environmentId, otherHead), deploymentRequestKey(requestedFor(43).environment_id, requestedHead)];
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parseDeploymentRequestKey(key), { environmentId, headSha: requestedHead });
  });

  test("throws a TypeError for anything but an environment ID and a full lowercase head SHA", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => deploymentRequestKey(value, requestedHead), TypeError);
    }
    for (const value of [undefined, "", sha("B"), requestedHead.slice(1), `${requestedHead}0`, requestedHead.slice(0, 7),
      Object(requestedHead), { toString: () => requestedHead }]) {
      assert.throws(() => deploymentRequestKey(environmentId, value), TypeError);
    }
  });

  test("parses only exactly a deployment request key", () => {
    for (const name of [
      undefined,
      42,
      `preview-deployment-requests/v0/${environmentId}/${requestedHead}.json`,
      `preview-deployment-requests/v1/${environmentId}/${sha("B")}.json`,
      `preview-deployment-requests/v1/${environmentId}/${requestedHead}.json/x`,
      `preview-deployment-requests/v1/${environmentId}/x/${requestedHead}.json`,
      `preview-deployment-requests/v1/${environmentId}/${requestedHead}`,
      `preview-deployment-requests/v1/${environmentId}.json`,
      `/preview-deployment-requests/v1/${environmentId}/${requestedHead}.json`,
      ...otherKeys,
    ]) {
      assert.equal(parseDeploymentRequestKey(name), undefined, String(name));
    }
  });
});

describe("writeDeploymentRequest", () => {
  test("creates the request once, authorizes just before the upload and reads it back pinned", async () => {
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
      uploadType: "media", name: key, ifGenerationMatch: "0", fields: "bucket,name,generation",
    });
    const pinned = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(pinned.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.equal(await unused(w), false);
  });

  test("stores exactly the canonical JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-deployment-request/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_sha":"${requestedHead}","head_ref":"feat/pr-42",` +
        `"approval_generation":"1680000000000001","inventory_digest":"${digest("d")}",` +
        `"workflow_id":"321","run_id":"9001","run_attempt":"1",` +
        `"controller_sha":"${sha("c")}","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts an observation at the bucket's own creation instant and refuses one a millisecond later", async () => {
    const w = world();
    const atCreation = requestFor(desired, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
    const late = requestFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" });
    assert.deepEqual(await write(world(), { entry: late }), refused("write-unconfirmed"));
  });

  test("derives the key from desired alone and ignores any supplied key, target, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: previewChangeKey(environmentId, requestedHead), bucket: "other-bucket",
      environmentId: requestedFor(43).environment_id, headSha: otherHead, prNumber: "43",
      ref: "refs/heads/main", url: "https://storage.googleapis.com/x", target: { limit: 1 },
    });
    assert.equal(result.state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
  });

  test("refuses invalid, unbound or drifting input without a request or authorization", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    const { observed_at: _observedAt, ...missing } = entry;
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    const withGetter = { ...entry };
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const decimals = ["approval_generation", "workflow_id", "run_id"];
    const dependabot = requestedFor(42, requestedHead, "dependabot/npm_and_yarn/x-1.2.3");
    const cases = [
      ...[
        { schema: "workspace-preview-deployment-request/v2" },
        { schema: "workspace-preview-change/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: "042" },
        { environment_id: requestedFor(43).environment_id },
        // The head and ref are exactly the ones desired names.
        { head_sha: otherHead },
        { head_sha: sha("B") },
        { head_sha: requestedHead.slice(0, 7) },
        { head_ref: "feat/other" },
        { head_ref: "refs/heads/feat/pr-42" },
        { head_ref: "main" },
        { head_ref: "" },
        ...decimals.flatMap((field) => [
          { [field]: "0" }, { [field]: "01" }, { [field]: "-1" }, { [field]: "1.5" }, { [field]: " 1" },
          { [field]: "1".repeat(21) }, { [field]: "" }, { [field]: 1680000000000001 },
        ]),
        { inventory_digest: digest("D") },
        { inventory_digest: digest("d").slice(1) },
        { inventory_digest: `${digest("d")}0` },
        { inventory_digest: `sha256:${digest("d")}` },
        { inventory_digest: digest("g") },
        { inventory_digest: "" },
        { run_attempt: "2" },
        { run_attempt: "0" },
        { run_attempt: 1 },
        { controller_sha: sha("C") },
        { controller_sha: "main" },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: 1765879872345 },
        { extra: "x" },
        { url: "https://example.invalid" },
      ].map((overrides) => ({ entry: requestFor(desired, overrides) })),
      { entry: requestFor(requestedFor(43)) },
      { entry: requestFor(requestedFor(42, otherHead)) },
      { entry: requestFor(requestedFor(42, requestedHead, "feat/other")) },
      { entry: changeFor(desired) },
      { entry: receiptFor(desired) },
      { entry: progressFor(desired, "image") },
      { entry: reordered },
      { entry: missing },
      { entry: Object.create(entry) },
      { entry: Object.assign(Object.create(null), entry) },
      { entry: withGetter },
      { entry: { ...entry, [Symbol("extra")]: "x" } },
      { entry: hidden },
      { entry: JSON.stringify(entry) },
      { entry: entryBytes },
      { entry: null },
      { desired: requestedFor(43) },
      { desired: requestedFor(42, otherHead) },
      { desired: requestedFor(42, requestedHead, "feat/other") },
      // A Dependabot branch never requests a deployment, even with a matching entry.
      { desired: dependabot, entry: requestFor(dependabot) },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
      { desired: environmentId },
      { accessToken: "" },
      { accessToken: "bad token\n" },
      { request: undefined },
      { request: "fetch" },
      { authorize: undefined },
      { authorize: true },
    ];
    for (const overrides of cases) {
      const w = world();
      let asked = false;
      const authorize = async () => (asked = true);
      assert.deepEqual(await write(w, { authorize, ...overrides }), refused("invalid-input"), JSON.stringify(overrides));
      assert.equal(w.calls.length, 0, JSON.stringify(overrides));
      assert.equal(asked, false);
    }
    for (const input of [undefined, null, "input", [entry]]) {
      assert.deepEqual(await writeDeploymentRequest(input), refused("invalid-input"));
    }
  });

  test("a request on the longest branch stays within the size limit", async () => {
    const longDesired = requestedFor(42, requestedHead, `feat/${"x".repeat(195)}`);
    const long = requestFor(longDesired);
    assert.ok(encode(long).byteLength <= 4 * 1024);
    assert.equal((await write(world(), { desired: longDesired, entry: long })).state, "created");
  });

  test("throwing getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "run_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...entry }, { ownKeys: () => { throw new Error("detail"); } });
    const base = { desired, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry, get accessToken() { throw new Error("detail"); } },
      { accessToken, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writeDeploymentRequest(input), refused("invalid-input"));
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
    const pending = writeDeploymentRequest(input);
    mutableEntry.inventory_digest = digest("f");
    mutableDesired.version.head_sha = otherHead;
    mutableDesired.branch.head_ref = "feat/other";
    input.entry = requestFor(requestedFor(43));
    assert.equal((await pending).state, "created");
    assert.equal(reads, 1);
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  for (const [name, authorize] of [
    ["false", async () => false],
    ["the string true", async () => "true"],
    ["a boxed true", async () => Object(true)],
    ["a rejection", async () => { throw new Error("authority detail"); }],
  ]) {
    test(`refuses when authority answers ${name}, without an upload`, async () => {
      const w = world();
      assert.deepEqual(await write(w, { authorize }), refused("unauthorized"));
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), true);
    });
  }

  for (const [name, history] of [
    ["a live request", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent request", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["only a soft-deleted request", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single request: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assert.deepEqual(await write(w, { authorize: async () => (asked = true) }), refused("history-present"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("a foreign bucket before authorization cannot receive a request", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    let asked = false;
    assert.deepEqual(await write(w, { authorize: () => (asked = true) }), refused("unverified"));
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
  });

  test("reports a precondition failure as a conflict and does not retry", async () => {
    const w = world({ hooks: { upload: () => json(412, { error: { message: "provider detail" } }) } });
    assert.deepEqual(await write(w), refused("write-conflict"));
    assert.equal(w.uploads().length, 1);
    assert.equal(w.calls.length, 4);
  });

  test("lets exactly one of two racing writers create the request", async () => {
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
    const rival = requestFor(desired, { run_id: "9002" });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? entry : rival);
  });

  test("an uncertain lost reply is never replayed; a later read finds what the bucket kept", async () => {
    const w = world({
      hooks: {
        upload: (call, { write: store }) => {
          store(key, call.bytes);
          throw new TypeError("socket hang up");
        },
      },
    });
    let asked = 0;
    assert.deepEqual(await write(w, { authorize: async () => ++asked > 0 }), refused("write-unconfirmed"));
    assert.equal(asked, 1);
    assert.equal(w.calls.length, 4);
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(await write(w, { authorize: assert.fail }), refused("history-present"));
    assert.equal(w.uploads().length, 1);
  });

  test("a lost reply that stored nothing leaves the key unused, without a replay", async () => {
    const w = world({ hooks: { upload: () => { throw new TypeError("socket hang up"); } } });
    assert.deepEqual(await write(w), refused("write-unconfirmed"));
    assert.equal(w.uploads().length, 1);
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), true);
  });

  for (const [name, hooks] of Object.entries({
    "a newer generation after the upload": { afterUpload: ({ write: store }) => store(key, entryBytes) },
    "a soft-deleted generation after the upload": { afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001") },
    "an upload naming a generation the history lacks": {
      upload: () => json(200, { bucket, name: key, generation: "1700000000000099" }),
    },
    "an upload naming another head's key": {
      upload: () => json(200, { bucket, name: deploymentRequestKey(environmentId, otherHead), generation: "1700000000000009" }),
    },
    "readback content differing from the upload": {
      media: (_call, entryState) => media(entryState, entryState.live.generation, encode(entry, 1)),
    },
  })) {
    test(`refuses with ${name}`, async () => {
      const w = world({ hooks });
      assert.deepEqual(await write(w), refused("write-unconfirmed"));
      assert.equal(w.uploads().length, 1);
    });
  }

  test("keeps every head of a PR and two PRs at the same head apart", async () => {
    const w = world();
    const nextHead = requestedFor(42, sha("d"));
    const otherPr = requestedFor(43);
    assert.equal((await write(w)).state, "created");
    for (const sibling of [nextHead, otherPr, requestedFor(42, otherHead)]) {
      assert.equal(await read(w, { desired: sibling }), undefined);
      assert.equal(await unused(w, { desired: sibling }), true);
      assert.deepEqual(await write(w, { desired: sibling }), refused("invalid-input"));
    }
    for (const sibling of [nextHead, otherPr]) {
      assert.equal((await write(w, { desired: sibling, entry: requestFor(sibling) })).state, "created");
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key, deploymentRequestKey(environmentId, sha("d")), deploymentRequestKey(otherPr.environment_id, requestedHead),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("no related record blocks or stands in for a request", async () => {
    const w = world();
    w.write(previewChangeKey(environmentId, requestedHead), encode(changeFor(desired)));
    w.write(rolloutProgressKey(environmentId, requestedHead, "image"), encode(progressFor(desired, "image")));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(deploymentRequestKey(environmentId, otherHead), encode(requestFor(requestedFor(42, otherHead))));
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

describe("readDeploymentRequest", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing request", async () => {
    assert.equal(await read(world()), undefined);
  });

  for (const [name, mutate] of Object.entries({
    "a replaced generation": (w) => w.write(key, entryBytes),
    "an earlier noncurrent generation": (w) => w.at(key).noncurrent.push({ generation: "1600000000000001", bytes: entryBytes }),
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
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes]),
    "a trailing newline": new Uint8Array([...entryBytes, 0x0a]),
    "escaped but equal text": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"run_id"', '"run\\u005fid"')
    ),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(requestFor(requestedFor(42, otherHead))),
    "another PR": encode(requestFor(requestedFor(43))),
    "another branch": encode(requestFor(requestedFor(42, requestedHead, "feat/other"))),
    "another schema": encode(requestFor(desired, { schema: "workspace-preview-deployment-request/v2" })),
    "a preview change": encode(changeFor(desired)),
    "a second run attempt": encode(requestFor(desired, { run_attempt: "2" })),
    "an uppercase inventory digest": encode(requestFor(desired, { inventory_digest: digest("D") })),
    "an observation after the bucket created it": encode(requestFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  for (const [name, hooks] of Object.entries({
    "a foreign bucket project": { bucket: () => json(200, { name: bucket, projectNumber: "1" }) },
    "content of another generation": { media: (_call, entryState) => media(entryState, "1700000000000002") },
    "a soft delete between content and listing": {
      media: (_call, entryState, { at }) => {
        const reply = media(entryState);
        at(key).softDeleted.push("1600000000000001");
        return reply;
      },
    },
    "a soft-deleted history alone naming a generation": {
      list: (flag) => (flag === "softDeleted" ? json(200, { items: [{ bucket, name: key, generation: "1600000000000001" }] }) : undefined),
    },
    "a transport failure": { metadata: () => { throw new TypeError("network detail"); } },
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = world({ hooks });
      w.write(key, entryBytes);
      assert.equal(await read(w), undefined);
    });
  }

  test("is undefined for bad input, without a request", async () => {
    const w = stored();
    const dependabot = requestedFor(42, requestedHead, "dependabot/github_actions/x");
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { desired: dependabot },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) {
      assert.equal(await readDeploymentRequest(input), undefined);
      assert.equal(await unusedDeploymentRequest(input), false);
    }
    assert.equal(w.calls.length, 0);
  });

  test("a request stored for another branch of the same head is not this request", async () => {
    const w = stored(encode(requestFor(requestedFor(42, requestedHead, "feat/other"))));
    assert.equal(await read(w), undefined);
    assert.notEqual(await read(w, { desired: requestedFor(42, requestedHead, "feat/other") }), undefined);
  });
});

describe("unusedDeploymentRequest", () => {
  test("is true for an empty history in the verified bucket, with reads only", async () => {
    const w = world();
    assert.equal(await unused(w), true);
    assert.deepEqual(shapes(w), ["bucket", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  for (const [name, objects] of Object.entries({
    "a live object": { [key]: { live: { generation: "1600000000000001", bytes: entryBytes } } },
    "a noncurrent generation": { [key]: { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] } },
    "only a soft-deleted generation": { [key]: { softDeleted: ["1600000000000001"] } },
  })) {
    test(`is false with ${name}`, async () => {
      assert.equal(await unused(world({ objects })), false);
    });
  }

  test("is false for a foreign bucket project", async () => {
    assert.equal(await unused(world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } })), false);
  });
});

describe("storage keeps deployment requests apart from every other record", () => {
  const foreign = "wp-000000-42";
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));

  test("the request history reports both histories, soft-deleted generations included", async () => {
    const w = world({ objects: { [key]: {
      live: { generation: "1600000000000003", bytes: entryBytes },
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
      softDeleted: ["1600000000000001"],
    } } });
    assert.deepEqual(await readDeploymentRequestHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
  });

  test("the request history refuses every key but exactly a request key, without a request", async () => {
    const w = world();
    for (const target of [undefined, 42, `${key}.bak`, `preview-deployment-requests/v1/${foreign}/${requestedHead}.json`,
      "preview-deployment-requests/v1/", ...otherKeys]) {
      await assert.rejects(readDeploymentRequestHistory({ key: target, accessToken, request: w.request }), { reason: "invalid-input" });
    }
    await assert.rejects(readDeploymentRequestHistory(undefined), { reason: "invalid-input" });
    assert.equal(w.calls.length, 0);
  });

  test("the request writer reaches only canonical requests of the head its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [target, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [deploymentRequestKey(environmentId, otherHead), entryBytes],
      [deploymentRequestKey(requestedFor(43).environment_id, requestedHead), entryBytes],
      [`preview-deployment-requests/v1/${foreign}/${requestedHead}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-deployment-requests/v0/${environmentId}/${requestedHead}.json`, entryBytes],
      [key, encode(changeFor(desired))],
      [key, encode(entry, 2)],
      [key, encode(requestFor(desired, { head_ref: "main" }))],
      [key, encode(requestFor(requestedFor(42, requestedHead, "dependabot/npm_and_yarn/x")))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assert.deepEqual(await createDeploymentRequestRecord({ ...source, key: target, bytes }), refused("invalid-input"));
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the head by key; the journal also pins the branch.
    assert.equal((await createDeploymentRequestRecord({ ...source, key, bytes: entryBytes })).state, "created");
  });

  test("the request writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createDeploymentRequestRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer and history refuses a request key and request bytes", async () => {
    const w = world();
    for (const name of writers.filter((writer) => writer !== "createDeploymentRequestRecord")) {
      assert.deepEqual(
        await storage[name]({ key, accessToken, request: w.request, authorize: assert.fail, bytes: entryBytes }),
        refused("invalid-input"),
        name
      );
    }
    for (const name of Object.keys(storage).filter((reader) => /^read[A-Za-z]*History$/.test(reader))) {
      if (name === "readDeploymentRequestHistory") continue;
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary replacement and the unused check cannot target a request", async () => {
    const w = stored();
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", entryBytes), {
      reason: "invalid-scope",
    });
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
