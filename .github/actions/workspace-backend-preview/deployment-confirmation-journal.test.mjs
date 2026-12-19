import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import {
  deploymentConfirmationKey,
  deploymentConfirmationSchema,
  readDeploymentConfirmation,
  unusedDeploymentConfirmation,
  writeDeploymentConfirmation,
} from "./deployment-confirmation-journal.mjs";
import { confirmationFor } from "./deployment-confirmation-journal.test-utils.mjs";
import { parseDeploymentConfirmationKey } from "./deployment-confirmation-record.mjs";
import { deploymentRequestKey } from "./deployment-request-journal.mjs";
import { requestedFor, requestedHead, requestFor } from "./deployment-request-journal.test-utils.mjs";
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
import { previewDispatchKey } from "./preview-dispatch-record.mjs";
import { previewRunStartKey } from "./preview-run-start-record.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const { createDeploymentConfirmationRecord, readDeploymentConfirmationHistory, replaceStoredRecord, unusedRecordKey } =
  storage;

const desired = requestedFor();
const environmentId = desired.environment_id;
const otherHead = sha("a");
const key = deploymentConfirmationKey(environmentId, requestedHead);
const requestKey = deploymentRequestKey(environmentId, requestedHead);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = confirmationFor(desired);
const entryBytes = encode(entry);
const requestBytes = encode(requestFor(desired));

const write = (w, overrides = {}) =>
  writeDeploymentConfirmation({ desired, accessToken, request: w.request, entry, authorize: async () => true, ...overrides });
const read = (w, overrides = {}) => readDeploymentConfirmation({ desired, accessToken, request: w.request, ...overrides });
const unused = (w, overrides = {}) =>
  unusedDeploymentConfirmation({ desired, accessToken, request: w.request, ...overrides });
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

// One valid key of every other write-once and ordinary record kind, each at
// the confirmed head where the kind names one.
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
  requestKey,
  previewDispatchKey(environmentId, requestedHead, digest("e"), digest("7")),
  previewRunStartKey(environmentId, requestedHead, digest("e"), "424242"),
];

describe("deploymentConfirmationKey", () => {
  test("names one confirmed head of one environment outside every other record and stack prefix", () => {
    assert.equal(deploymentConfirmationSchema, "workspace-preview-deployment-confirmation/v1");
    assert.equal(key, `preview-deployment-confirmations/v1/${environmentId}/${requestedHead}.json`);
    const keys = [
      key,
      deploymentConfirmationKey(environmentId, otherHead),
      deploymentConfirmationKey(requestedFor(43).environment_id, requestedHead),
    ];
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parseDeploymentConfirmationKey(key), { environmentId, headSha: requestedHead });
  });

  test("throws a TypeError for anything but an environment ID and a full lowercase head SHA", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => deploymentConfirmationKey(value, requestedHead), TypeError);
    }
    for (const value of [undefined, "", sha("B"), requestedHead.slice(1), `${requestedHead}0`, requestedHead.slice(0, 7),
      Object(requestedHead), { toString: () => requestedHead }]) {
      assert.throws(() => deploymentConfirmationKey(environmentId, value), TypeError);
    }
  });

  test("parses only exactly a deployment confirmation key", () => {
    for (const name of [
      undefined,
      42,
      `preview-deployment-confirmations/v0/${environmentId}/${requestedHead}.json`,
      `preview-deployment-confirmations/v1/${environmentId}/${sha("B")}.json`,
      `preview-deployment-confirmations/v1/${environmentId}/${requestedHead}.json/x`,
      `preview-deployment-confirmations/v1/${environmentId}/x/${requestedHead}.json`,
      `preview-deployment-confirmations/v1/${environmentId}/${requestedHead}`,
      `preview-deployment-confirmations/v1/${environmentId}.json`,
      `/preview-deployment-confirmations/v1/${environmentId}/${requestedHead}.json`,
      ...otherKeys,
    ]) {
      assert.equal(parseDeploymentConfirmationKey(name), undefined, String(name));
    }
  });
});

describe("writeDeploymentConfirmation", () => {
  test("creates the confirmation once, authorizes just before the upload and reads it back pinned", async () => {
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
      `{"schema":"workspace-preview-deployment-confirmation/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_sha":"${requestedHead}","head_ref":"feat/pr-42",` +
        `"intent_generation":"1700000000000001","intent_digest":"${digest("5")}",` +
        `"deployment_id":"dpl_requested42","deployment_created_at":"2026-12-16T10:11:12.300Z",` +
        `"observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts a deployment created at the observation and an observation at the bucket's creation", async () => {
    const w = world();
    const edges = confirmationFor(desired, { deployment_created_at: createdAt, observed_at: createdAt });
    assert.equal((await write(w, { entry: edges })).state, "created");
    assert.deepEqual((await read(w)).entry, edges);
  });

  test("refuses an observation a millisecond after the bucket created it, without a replay", async () => {
    const w = world();
    const late = confirmationFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" });
    assert.deepEqual(await write(w, { entry: late }), refused("write-unconfirmed"));
    assert.equal(w.uploads().length, 1);
    assert.equal(await read(w), undefined);
    assert.deepEqual(await write(w, { authorize: assert.fail }), refused("history-present"));
  });

  test("derives the key from desired alone and ignores any supplied key, target, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: requestKey, bucket: "other-bucket",
      environmentId: requestedFor(43).environment_id, headSha: otherHead, prNumber: "43",
      ref: "refs/heads/main", url: "https://storage.googleapis.com/x", target: { limit: 1 },
      deploymentId: "dpl_other42",
    });
    assert.equal(result.state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
  });

  test("refuses invalid, unbound or drifting input without a request or authorization", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    const { observed_at: _observedAt, ...missing } = entry;
    const { deployment_created_at: _createdAt, ...noCreation } = entry;
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    const withGetter = { ...entry };
    Object.defineProperty(withGetter, "deployment_id", { enumerable: true, get: () => "dpl_requested42" });
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const dependabot = requestedFor(42, requestedHead, "dependabot/npm_and_yarn/x-1.2.3");
    const instants = ["deployment_created_at", "observed_at"];
    const cases = [
      ...[
        { schema: "workspace-preview-deployment-confirmation/v2" },
        { schema: "workspace-preview-deployment-request/v1" },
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
        { intent_generation: "0" },
        { intent_generation: "01" },
        { intent_generation: "-1" },
        { intent_generation: "1.5" },
        { intent_generation: " 1" },
        { intent_generation: "1".repeat(21) },
        { intent_generation: "" },
        { intent_generation: 1700000000000001 },
        { intent_digest: digest("D") },
        { intent_digest: digest("5").slice(1) },
        { intent_digest: `${digest("5")}0` },
        { intent_digest: `sha256:${digest("5")}` },
        { intent_digest: digest("g") },
        { intent_digest: "" },
        { deployment_id: "dpl_" },
        { deployment_id: "requested42" },
        { deployment_id: "dpl_requested-42" },
        { deployment_id: `dpl_${"x".repeat(65)}` },
        { deployment_id: "DPL_requested42" },
        { deployment_id: "" },
        ...instants.flatMap((field) => [
          { [field]: "2026-12-16T10:11:12Z" },
          { [field]: "2026-12-16T10:11:12.3Z" },
          { [field]: "2026-12-16T10:11:12.345+00:00" },
          { [field]: "2026-12-16 10:11:12.345Z" },
          { [field]: "2026-02-30T10:11:12.345Z" },
          { [field]: "+002026-12-16T10:11:12.345Z" },
          { [field]: "" },
          { [field]: 1765879872345 },
        ]),
        // The deployment cannot postdate the observation of it.
        { deployment_created_at: "2026-12-16T10:11:12.346Z" },
        { deployment_created_at: "2026-12-16T10:11:12.300Z", observed_at: "2026-12-16T10:11:12.299Z" },
        { extra: "x" },
        { url: "https://example.invalid" },
      ].map((overrides) => ({ entry: confirmationFor(desired, overrides) })),
      { entry: confirmationFor(requestedFor(43)) },
      { entry: confirmationFor(requestedFor(42, otherHead)) },
      { entry: confirmationFor(requestedFor(42, requestedHead, "feat/other")) },
      { entry: requestFor(desired) },
      { entry: changeFor(desired) },
      { entry: receiptFor(desired) },
      { entry: progressFor(desired, "image") },
      { entry: reordered },
      { entry: missing },
      { entry: noCreation },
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
      // A Dependabot branch never confirms a deployment, even with a matching entry.
      { desired: dependabot, entry: confirmationFor(dependabot) },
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
      assert.deepEqual(await writeDeploymentConfirmation(input), refused("invalid-input"));
    }
  });

  test("a confirmation on the longest branch with the longest deployment stays within the size limit", async () => {
    const longDesired = requestedFor(42, requestedHead, `feat/${"x".repeat(195)}`);
    const long = confirmationFor(longDesired, { deployment_id: `dpl_${"x".repeat(64)}`, intent_generation: "9".repeat(20) });
    assert.ok(encode(long).byteLength <= 4 * 1024);
    assert.equal((await write(world(), { desired: longDesired, entry: long })).state, "created");
  });

  test("throwing getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "deployment_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...entry }, { ownKeys: () => { throw new Error("detail"); } });
    const base = { desired, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry: new Proxy({ ...entry }, {}) },
      { ...base, entry, get accessToken() { throw new Error("detail"); } },
      { accessToken, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writeDeploymentConfirmation(input), refused("invalid-input"));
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
    const pending = writeDeploymentConfirmation(input);
    mutableEntry.deployment_id = "dpl_other42";
    mutableDesired.version.head_sha = otherHead;
    mutableDesired.branch.head_ref = "feat/other";
    input.entry = confirmationFor(requestedFor(43));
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
    ["a live confirmation", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent confirmation", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["only a soft-deleted confirmation", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single confirmation: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assert.deepEqual(await write(w, { authorize: async () => (asked = true) }), refused("history-present"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("a foreign bucket before authorization cannot receive a confirmation", async () => {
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

  test("lets exactly one of two racing writers create the confirmation", async () => {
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
    const rival = confirmationFor(desired, { deployment_id: "dpl_rival42" });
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
    "an upload naming the request at the same head": {
      upload: () => json(200, { bucket, name: requestKey, generation: "1700000000000009" }),
    },
    "an upload naming another head's key": {
      upload: () => json(200, { bucket, name: deploymentConfirmationKey(environmentId, otherHead), generation: "1700000000000009" }),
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
      assert.equal((await write(w, { desired: sibling, entry: confirmationFor(sibling) })).state, "created");
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key, deploymentConfirmationKey(environmentId, sha("d")), deploymentConfirmationKey(otherPr.environment_id, requestedHead),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("no same-head sibling or other record blocks or stands in for a confirmation", async () => {
    const w = world();
    w.write(requestKey, requestBytes);
    w.write(previewChangeKey(environmentId, requestedHead), encode(changeFor(desired)));
    w.write(rolloutProgressKey(environmentId, requestedHead, "image"), encode(progressFor(desired, "image")));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(deploymentConfirmationKey(environmentId, otherHead), encode(confirmationFor(requestedFor(42, otherHead))));
    assert.equal(await unused(w), true);
    assert.equal(await read(w), undefined);
    assert.equal((await write(w)).state, "created");
    // The request at the same head stays exactly as it was.
    assert.deepEqual(w.at(requestKey).live.bytes, requestBytes);
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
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

describe("readDeploymentConfirmation", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing confirmation, even beside the request at the same head", async () => {
    assert.equal(await read(world()), undefined);
    const w = stored(requestBytes, requestKey);
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), true);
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
      new TextDecoder().decode(entryBytes).replace('"deployment_id"', '"deployment\\u005fid"')
    ),
    "an oversized body": encode({ ...entry, head_ref: "x".repeat(5 * 1024) }),
    "another head": encode(confirmationFor(requestedFor(42, otherHead))),
    "another PR": encode(confirmationFor(requestedFor(43))),
    "another branch": encode(confirmationFor(requestedFor(42, requestedHead, "feat/other"))),
    "another schema": encode(confirmationFor(desired, { schema: "workspace-preview-deployment-confirmation/v2" })),
    "the request at the same head": requestBytes,
    "a preview change": encode(changeFor(desired)),
    "a malformed deployment": encode(confirmationFor(desired, { deployment_id: "dpl_" })),
    "an uppercase intent digest": encode(confirmationFor(desired, { intent_digest: digest("D") })),
    "a zero intent generation": encode(confirmationFor(desired, { intent_generation: "0" })),
    "a second-precision deployment time": encode(confirmationFor(desired, { deployment_created_at: "2026-12-16T10:11:12Z" })),
    "a deployment after the observation": encode(confirmationFor(desired, { deployment_created_at: "2026-12-16T10:11:12.346Z" })),
    "an observation after the bucket created it": encode(confirmationFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
    "a deployment and observation after the bucket created it": encode(confirmationFor(desired, {
      deployment_created_at: "2026-12-16T10:11:12.530Z", observed_at: "2026-12-16T10:11:12.530Z",
    })),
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
      assert.equal(await readDeploymentConfirmation(input), undefined);
      assert.equal(await unusedDeploymentConfirmation(input), false);
    }
    assert.equal(
      await readDeploymentConfirmation({ desired, request: w.request, get accessToken() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("a confirmation stored for another branch of the same head is not this confirmation", async () => {
    const w = stored(encode(confirmationFor(requestedFor(42, requestedHead, "feat/other"))));
    assert.equal(await read(w), undefined);
    assert.notEqual(await read(w, { desired: requestedFor(42, requestedHead, "feat/other") }), undefined);
  });
});

describe("unusedDeploymentConfirmation", () => {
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

describe("storage keeps deployment confirmations apart from every other record", () => {
  const foreign = "wp-000000-42";
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));

  test("exposes exactly one confirmation writer and one confirmation history", () => {
    assert.deepEqual(writers.filter((name) => /DeploymentConfirmation/.test(name)), ["createDeploymentConfirmationRecord"]);
    assert.deepEqual(histories.filter((name) => /DeploymentConfirmation/.test(name)), ["readDeploymentConfirmationHistory"]);
  });

  test("the confirmation history reports both histories, soft-deleted generations included", async () => {
    const w = world({ objects: { [key]: {
      live: { generation: "1600000000000003", bytes: entryBytes },
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
      softDeleted: ["1600000000000001"],
    } } });
    assert.deepEqual(await readDeploymentConfirmationHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("the confirmation history refuses every key but exactly a confirmation key, without a request", async () => {
    const w = world();
    for (const target of [undefined, 42, `${key}.bak`, `preview-deployment-confirmations/v1/${foreign}/${requestedHead}.json`,
      "preview-deployment-confirmations/v1/", ...otherKeys]) {
      await assert.rejects(readDeploymentConfirmationHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readDeploymentConfirmationHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readDeploymentConfirmationHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the confirmation writer reaches only canonical confirmations of the head its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [target, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [requestKey, requestBytes],
      [deploymentConfirmationKey(environmentId, otherHead), entryBytes],
      [deploymentConfirmationKey(requestedFor(43).environment_id, requestedHead), entryBytes],
      [`preview-deployment-confirmations/v1/${foreign}/${requestedHead}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-deployment-confirmations/v0/${environmentId}/${requestedHead}.json`, entryBytes],
      [key, requestBytes],
      [key, encode(changeFor(desired))],
      [key, encode(entry, 2)],
      [key, encode(confirmationFor(desired, { head_ref: "main" }))],
      [key, encode(confirmationFor(desired, { deployment_created_at: "2026-12-16T10:11:12.346Z" }))],
      [key, encode(confirmationFor(requestedFor(42, requestedHead, "dependabot/npm_and_yarn/x")))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assert.deepEqual(await createDeploymentConfirmationRecord({ ...source, key: target, bytes }), refused("invalid-input"),
        String(target));
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the head by key; the journal also pins the branch.
    const moved = encode(confirmationFor(requestedFor(42, requestedHead, "feat/other")));
    assert.equal((await createDeploymentConfirmationRecord({ ...source, key, bytes: moved })).state, "created");
  });

  test("the confirmation writer refuses a throwing input without a request", async () => {
    const w = world();
    const value = { key, accessToken, request: w.request, authorize: assert.fail, get bytes() { throw new Error("detail"); } };
    assert.deepEqual(await createDeploymentConfirmationRecord(value), refused("invalid-input"));
    assert.deepEqual(await createDeploymentConfirmationRecord(undefined), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("the confirmation writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createDeploymentConfirmationRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer and history refuses a confirmation key and confirmation bytes", async () => {
    const w = world();
    for (const name of writers.filter((writer) => writer !== "createDeploymentConfirmationRecord")) {
      for (const [target, bytes] of [[key, entryBytes], [requestKey, entryBytes]]) {
        assert.deepEqual(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          refused("invalid-input"),
          `${name} ${target}`
        );
      }
    }
    for (const name of histories) {
      if (name === "readDeploymentConfirmationHistory") continue;
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary replacement and the unused check cannot target a confirmation", async () => {
    const w = stored();
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", entryBytes), {
      reason: "invalid-scope",
    });
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
