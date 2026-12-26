import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentRequestKey } from "./deployment-request-journal.mjs";
import { requestFor } from "./deployment-request-journal.test-utils.mjs";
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
import { previewDispatchKey } from "./preview-dispatch-journal.mjs";
import {
  coverageTargetFor,
  dispatchedFor,
  dispatchedHead,
  dispatchFor,
  historyDigest,
  runtimeGeneration,
} from "./preview-dispatch-journal.test-utils.mjs";
import {
  previewRunStartKey,
  previewRunStartSchema,
  readPreviewRunStart,
  unusedPreviewRunStart,
  writePreviewRunStart,
} from "./preview-run-start-journal.mjs";
import { intentDigest, intentGeneration, runStartFor, startedRunId } from "./preview-run-start-journal.test-utils.mjs";
import { parsePreviewRunStartKey } from "./preview-run-start-record.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const { createPreviewRunStartRecord, readPreviewRunStartHistory, replaceStoredRecord, unusedRecordKey } = storage;

const desired = dispatchedFor();
const target = coverageTargetFor(desired);
const environmentId = desired.environment_id;
const runId = startedRunId;
const otherHead = sha("a");
const otherGeneration = digest("f");
const otherRunId = "424243";
const key = previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, runId);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = runStartFor(desired);
const entryBytes = encode(entry);

const input = (w, overrides = {}) => ({ desired, target, runId, accessToken, request: w.request, ...overrides });
const write = (w, overrides = {}) =>
  writePreviewRunStart(input(w, { entry, authorize: async () => true, ...overrides }));
const read = (w, overrides = {}) => readPreviewRunStart(input(w, overrides));
const unused = (w, overrides = {}) => unusedPreviewRunStart(input(w, overrides));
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
  previewChangeKey(environmentId, dispatchedHead),
  rolloutProgressKey(environmentId, dispatchedHead, "image"),
  deploymentRequestKey(environmentId, dispatchedHead),
  previewDispatchKey(environmentId, dispatchedHead, runtimeGeneration, historyDigest),
];

describe("previewRunStartKey", () => {
  test("names one run of one runtime generation at one head outside every other record and stack prefix", () => {
    assert.equal(previewRunStartSchema, "workspace-preview-run-start/v1");
    assert.equal(key, `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${runtimeGeneration}/${runId}.json`);
    const keys = [
      key,
      previewRunStartKey(environmentId, otherHead, runtimeGeneration, runId),
      previewRunStartKey(environmentId, dispatchedHead, otherGeneration, runId),
      previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, otherRunId),
      previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, "42424"),
      previewRunStartKey(dispatchedFor(43).environment_id, dispatchedHead, runtimeGeneration, runId),
    ];
    assert.equal(new Set(keys).size, keys.length);
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parsePreviewRunStartKey(key), {
      environmentId, headSha: dispatchedHead, generation: runtimeGeneration, runId,
    });
  });

  test("throws a TypeError for anything but an environment ID, a full head SHA, a lowercase hex generation and a run ID", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => previewRunStartKey(value, dispatchedHead, runtimeGeneration, runId), TypeError);
    }
    for (const value of [undefined, "", sha("B"), dispatchedHead.slice(1), `${dispatchedHead}0`, Object(dispatchedHead),
      { toString: () => dispatchedHead }]) {
      assert.throws(() => previewRunStartKey(environmentId, value, runtimeGeneration, runId), TypeError);
    }
    for (const value of [undefined, "", digest("E"), digest("g"), runtimeGeneration.slice(1), `${runtimeGeneration}0`,
      `sha256:${runtimeGeneration}`, Object(runtimeGeneration), "all"]) {
      assert.throws(() => previewRunStartKey(environmentId, dispatchedHead, value, runId), TypeError);
    }
    for (const value of [undefined, "", "0", "01", "-1", "1.5", " 1", "1e3", "9007199254740992", "1".repeat(17),
      424242, Object(runId), historyDigest, "../x"]) {
      assert.throws(() => previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, value), TypeError);
    }
  });

  test("parses only exactly a run start key", () => {
    const tail = `${dispatchedHead}/${runtimeGeneration}/${runId}`;
    for (const name of [
      undefined,
      42,
      `preview-e2e-starts/v0/${environmentId}/${tail}.json`,
      `preview-e2e-starts/v1/${environmentId}/${sha("B")}/${runtimeGeneration}/${runId}.json`,
      `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${digest("E")}/${runId}.json`,
      `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${runtimeGeneration}/0${runId}.json`,
      `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${runtimeGeneration}/${historyDigest}.json`,
      `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${runId}.json`,
      `preview-e2e-starts/v1/${environmentId}/${tail}/1.json`,
      `preview-e2e-starts/v1/${environmentId}/${tail}.json/x`,
      `preview-e2e-starts/v1/${environmentId}/${tail}`,
      `preview-e2e-starts/v1/${environmentId}.json`,
      `/preview-e2e-starts/v1/${environmentId}/${tail}.json`,
      `preview-e2e-starts/v1/x/${tail}.json`,
      ...otherKeys,
    ]) {
      assert.equal(parsePreviewRunStartKey(name), undefined, String(name));
    }
  });
});

describe("writePreviewRunStart", () => {
  test("creates the start once, authorizes just before the upload and reads it back pinned", async () => {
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
      `{"schema":"workspace-preview-run-start/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_sha":"${dispatchedHead}",` +
        `"deployment_id":"dpl_preview42","generation":"${runtimeGeneration}","e2e_run_id":"${runId}",` +
        `"history_digest":"${historyDigest}","intent_generation":"${intentGeneration}",` +
        `"intent_digest":"${intentDigest}","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts any well-formed history, intent generation and intent digest; the caller checks their links", async () => {
    for (const overrides of [
      { history_digest: digest("0") },
      { intent_generation: "1" },
      { intent_generation: "9".repeat(20) },
      { intent_digest: digest("a") },
    ]) {
      const w = world();
      const start = runStartFor(desired, overrides);
      assert.equal((await write(w, { entry: start })).state, "created", JSON.stringify(overrides));
      assert.deepEqual((await read(w)).entry, start);
    }
  });

  test("accepts an observation at the bucket's own creation instant and refuses one a millisecond later", async () => {
    const w = world();
    const atCreation = runStartFor(desired, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
    const late = runStartFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" });
    const lateWorld = world();
    assert.deepEqual(await write(lateWorld, { entry: late }), refused("write-unconfirmed"));
    // The bucket kept the late bytes, but a read refuses them too.
    assert.equal(await read(lateWorld), undefined);
  });

  test("derives the key from desired, target and run alone and ignores any supplied key, ref, workflow or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: previewDispatchKey(environmentId, dispatchedHead, runtimeGeneration, historyDigest), bucket: "other-bucket",
      environmentId: dispatchedFor(43).environment_id, headSha: otherHead, prNumber: "43", historyDigest: digest("9"),
      workflow: "other.yml", ref: "refs/heads/main", url: "https://storage.googleapis.com/x",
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
    Object.defineProperty(withGetter, "e2e_run_id", { enumerable: true, get: () => runId });
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const targetGetter = { ...target };
    Object.defineProperty(targetGetter, "generation", { enumerable: true, get: () => runtimeGeneration });
    const dependabot = dispatchedFor(42, dispatchedHead, "dependabot/npm_and_yarn/x-1.2.3");
    const digests = ["history_digest", "intent_digest"];
    const cases = [
      ...[
        { schema: "workspace-preview-run-start/v2" },
        { schema: "workspace-preview-dispatch/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: "042" },
        { environment_id: dispatchedFor(43).environment_id },
        // The head, deployment, generation and run are exactly the bound ones.
        { head_sha: otherHead },
        { head_sha: sha("B") },
        { head_sha: dispatchedHead.slice(0, 7) },
        { deployment_id: "dpl_other42" },
        { deployment_id: "dpl_" },
        { deployment_id: "preview42" },
        { generation: otherGeneration },
        { generation: digest("E") },
        { generation: runtimeGeneration.slice(1) },
        { e2e_run_id: otherRunId },
        { e2e_run_id: `0${runId}` },
        { e2e_run_id: Number(runId) },
        { e2e_run_id: "" },
        // Both digests are exactly 64 lowercase hex characters.
        ...digests.flatMap((field) => [
          { [field]: digest("D") }, { [field]: digest("g") }, { [field]: digest("5").slice(1) },
          { [field]: `${digest("5")}0` }, { [field]: `sha256:${digest("5")}` }, { [field]: "" }, { [field]: 5 },
        ]),
        { intent_generation: "0" },
        { intent_generation: "01" },
        { intent_generation: "-1" },
        { intent_generation: "1.5" },
        { intent_generation: " 1" },
        { intent_generation: "1e3" },
        { intent_generation: "1".repeat(21) },
        { intent_generation: "" },
        { intent_generation: 1700000000000001 },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: 1765879872345 },
        { observed_at: "" },
        { extra: "x" },
        { head_ref: "feat/pr-42" },
        { workflow_id: "321" },
        { url: "https://example.invalid" },
      ].map((overrides) => ({ entry: runStartFor(desired, overrides) })),
      { entry: runStartFor(dispatchedFor(43)) },
      { entry: runStartFor(dispatchedFor(42, otherHead)) },
      { entry: runStartFor(desired, {}, target, otherRunId) },
      { entry: dispatchFor(desired) },
      { entry: requestFor(desired) },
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
      { entry: new Proxy({ ...entry }, {}) },
      { entry: JSON.stringify(entry) },
      { entry: entryBytes },
      { entry: [entry] },
      { entry: null },
      // The desired environment names the live head.
      { desired: dispatchedFor(43) },
      { desired: dispatchedFor(42, otherHead) },
      // A Dependabot branch never starts a run, even with a matching entry.
      { desired: dependabot, entry: runStartFor(dependabot) },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
      { desired: environmentId },
      // The coverage target is the five-string proof of this environment at this head.
      { target: coverageTargetFor(desired, { deployment_id: "dpl_other42" }) },
      { target: coverageTargetFor(desired, { generation: otherGeneration }) },
      { target: coverageTargetFor(desired, { head_sha: otherHead }) },
      { target: coverageTargetFor(desired, { pr_number: "43" }) },
      { target: coverageTargetFor(dispatchedFor(43)) },
      { target: coverageTargetFor(desired, { generation: digest("E") }) },
      { target: coverageTargetFor(desired, { deployment_id: "preview42" }) },
      { target: { ...target, extra: "x" } },
      { target: { ...target, pr_number: 42 } },
      { target: (({ generation: _generation, ...rest }) => rest)(target) },
      { target: targetGetter },
      { target: new Proxy({ ...target }, {}) },
      { target: undefined },
      { target: JSON.stringify(target) },
      // The run is exactly the GitHub run ID string the entry names.
      { runId: otherRunId },
      { runId: Number(runId) },
      { runId: Object(runId) },
      { runId: `0${runId}` },
      { runId: "9007199254740992" },
      { runId: historyDigest },
      { runId: undefined },
      { accessToken: "" },
      { accessToken: "bad token\n" },
      { request: undefined },
      { request: "fetch" },
      { authorize: undefined },
      { authorize: true },
    ];
    for (const [index, overrides] of cases.entries()) {
      const w = world();
      let asked = false;
      const authorize = async () => (asked = true);
      assert.deepEqual(await write(w, { authorize, ...overrides }), refused("invalid-input"), `${index} ${JSON.stringify(overrides)}`);
      assert.equal(w.calls.length, 0, JSON.stringify(overrides));
      assert.equal(asked, false);
    }
    for (const value of [undefined, null, "input", [entry]]) {
      assert.deepEqual(await writePreviewRunStart(value), refused("invalid-input"));
    }
  });

  test("a start with the longest deployment and run ID stays within the size limit", async () => {
    const longRun = "9007199254740991";
    const longTarget = coverageTargetFor(desired, { deployment_id: `dpl_${"x".repeat(64)}` });
    const long = runStartFor(desired, { intent_generation: "9".repeat(20) }, longTarget, longRun);
    assert.ok(encode(long).byteLength <= 4 * 1024);
    assert.equal((await write(world(), { target: longTarget, runId: longRun, entry: long })).state, "created");
  });

  test("throwing getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "e2e_run_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...entry }, { ownKeys: () => { throw new Error("detail"); } });
    const throwingTarget = new Proxy({ ...target }, { ownKeys: () => { throw new Error("detail"); } });
    const base = input(w, { entry, authorize: assert.fail });
    for (const value of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, target: throwingTarget },
      { ...base, get accessToken() { throw new Error("detail"); } },
      { ...base, get runId() { throw new Error("detail"); } },
      { ...base, get target() { throw new Error("detail"); } },
      { ...base, get entry() { throw new Error("detail"); } },
      { accessToken, request: w.request, entry, target, runId, authorize: assert.fail,
        get desired() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writePreviewRunStart(value), refused("invalid-input"));
    }
    assert.equal(w.calls.length, 0);
  });

  test("reads each input once and copies desired, target, run and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableTarget = { ...target };
    const mutableEntry = { ...entry };
    const reads = { desired: 0, target: 0, runId: 0, entry: 0 };
    const value = {
      get desired() {
        reads.desired++;
        return mutableDesired;
      },
      get target() {
        reads.target++;
        return mutableTarget;
      },
      get runId() {
        reads.runId++;
        return runId;
      },
      get entry() {
        reads.entry++;
        return mutableEntry;
      },
      accessToken,
      request: w.request,
      authorize: async () => true,
    };
    const pending = writePreviewRunStart(value);
    mutableEntry.e2e_run_id = otherRunId;
    mutableEntry.intent_digest = digest("6");
    mutableTarget.generation = otherGeneration;
    mutableTarget.deployment_id = "dpl_other42";
    mutableDesired.version.head_sha = otherHead;
    assert.equal((await pending).state, "created");
    assert.deepEqual(reads, { desired: 1, target: 1, runId: 1, entry: 1 });
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  test("an entry edited while authority decides still stores the copy taken before the first await", async () => {
    const w = world();
    const mutableEntry = { ...entry };
    const authorize = async () => {
      mutableEntry.intent_generation = "1700000000000002";
      mutableEntry.history_digest = digest("9");
      return true;
    };
    assert.equal((await write(w, { entry: mutableEntry, authorize })).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("asks authority exactly once, with no arguments", async () => {
    const w = world();
    const calls = [];
    assert.equal((await write(w, { authorize: async (...args) => (calls.push(args), true) })).state, "created");
    assert.deepEqual(calls, [[]]);
  });

  for (const [name, authorize] of [
    ["false", async () => false],
    ["the string true", async () => "true"],
    ["a boxed true", async () => Object(true)],
    ["one", async () => 1],
    ["a thenable true", async () => ({ then: undefined, valueOf: () => true })],
    ["a rejection", async () => { throw new Error("authority detail"); }],
    ["a synchronous throw", () => { throw new Error("authority detail"); }],
  ]) {
    test(`refuses when authority answers ${name}, without an upload`, async () => {
      const w = world();
      assert.deepEqual(await write(w, { authorize }), refused("unauthorized"));
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), true);
    });
  }

  test("a synchronous literal true authorizes", async () => {
    assert.equal((await write(world(), { authorize: () => true })).state, "created");
  });

  for (const [name, history] of [
    ["a live start", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent start", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["only a soft-deleted start", { softDeleted: ["1600000000000001"] }],
    ["a noncurrent and a soft-deleted start", {
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }], softDeleted: ["1600000000000001"],
    }],
  ]) {
    test(`keeps the single start: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assert.deepEqual(await write(w, { authorize: async () => (asked = true) }), refused("history-present"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("a start naming another intent or history for the same run is refused once any start exists", async () => {
    const w = stored();
    for (const overrides of [
      { intent_generation: "1700000000000009" },
      { intent_digest: digest("6") },
      { history_digest: digest("9") },
      { observed_at: "2026-12-16T10:11:12.346Z" },
    ]) {
      assert.deepEqual(
        await write(w, { entry: runStartFor(desired, overrides), authorize: assert.fail }),
        refused("history-present")
      );
    }
    assert.equal(w.uploads().length, 0);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("a foreign bucket before authorization cannot receive a start", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    let asked = false;
    assert.deepEqual(await write(w, { authorize: () => (asked = true) }), refused("unverified"));
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
  });

  test("a history listing failure before authorization is unverified", async () => {
    const w = world({ hooks: { list: () => json(500, { error: { message: "provider detail" } }) } });
    assert.deepEqual(await write(w, { authorize: assert.fail }), refused("unverified"));
    assert.equal(w.uploads().length, 0);
  });

  test("reports a precondition failure as a conflict and does not retry", async () => {
    const w = world({ hooks: { upload: () => json(412, { error: { message: "provider detail" } }) } });
    assert.deepEqual(await write(w), refused("write-conflict"));
    assert.equal(w.uploads().length, 1);
    assert.equal(w.calls.length, 4);
  });

  test("lets exactly one of two writers recording the same run win", async () => {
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
    const rival = runStartFor(desired, { intent_digest: digest("6"), history_digest: digest("9") });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
    assert.equal(w.uploads().length, 2);
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("name") === key));
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? entry : rival);
    assert.deepEqual(w.at(key).noncurrent, []);
  });

  test("two different runs against the same generation each keep their own start", async () => {
    const w = world();
    const rival = runStartFor(desired, {}, target, otherRunId);
    const results = await Promise.all([write(w), write(w, { runId: otherRunId, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state), ["created", "created"]);
    assert.deepEqual((await read(w)).entry, entry);
    assert.deepEqual((await read(w, { runId: otherRunId })).entry, rival);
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

  test("a server error on the upload is unconfirmed and not retried", async () => {
    const w = world({ hooks: { upload: () => json(503, { error: { message: "provider detail" } }) } });
    assert.deepEqual(await write(w), refused("write-unconfirmed"));
    assert.equal(w.uploads().length, 1);
    assert.equal(w.calls.length, 4);
  });

  for (const [name, hooks] of Object.entries({
    "a newer generation after the upload": { afterUpload: ({ write: store }) => store(key, entryBytes) },
    "a soft-deleted generation after the upload": { afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001") },
    "an upload naming a generation the history lacks": {
      upload: () => json(200, { bucket, name: key, generation: "1700000000000099" }),
    },
    "an upload naming another run's key": {
      upload: () => json(200, {
        bucket, name: previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, otherRunId), generation: "1700000000000009",
      }),
    },
    "an upload naming another bucket": { upload: () => json(200, { bucket: "other-bucket", name: key, generation: "1700000000000009" }) },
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

  test("keeps every PR, head, generation and run apart", async () => {
    const w = world();
    const nextHead = dispatchedFor(42, sha("d"));
    const otherPr = dispatchedFor(43);
    assert.equal((await write(w)).state, "created");
    const siblings = [
      { desired: nextHead, target: coverageTargetFor(nextHead) },
      { desired: otherPr, target: coverageTargetFor(otherPr) },
      { target: coverageTargetFor(desired, { generation: otherGeneration }) },
      { runId: otherRunId },
    ];
    for (const sibling of siblings) {
      assert.equal(await read(w, sibling), undefined);
      assert.equal(await unused(w, sibling), true);
      assert.deepEqual(await write(w, sibling), refused("invalid-input"));
    }
    const entries = [
      runStartFor(nextHead),
      runStartFor(otherPr),
      runStartFor(desired, {}, siblings[2].target),
      runStartFor(desired, {}, target, otherRunId),
    ];
    for (const [index, sibling] of siblings.entries()) {
      assert.equal((await write(w, { ...sibling, entry: entries[index] })).state, "created");
      assert.deepEqual((await read(w, sibling)).entry, entries[index]);
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key,
      previewRunStartKey(environmentId, sha("d"), runtimeGeneration, runId),
      previewRunStartKey(otherPr.environment_id, dispatchedHead, runtimeGeneration, runId),
      previewRunStartKey(environmentId, dispatchedHead, otherGeneration, runId),
      previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, otherRunId),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("a later deployment on the same generation is not this start's deployment", async () => {
    const w = stored();
    const moved = coverageTargetFor(desired, { deployment_id: "dpl_other42" });
    assert.equal(await read(w, { target: moved }), undefined);
    // The key does not name the deployment, so the run's start is still taken.
    assert.equal(await unused(w, { target: moved }), false);
    assert.deepEqual(
      await write(w, { target: moved, entry: runStartFor(desired, {}, moved), authorize: assert.fail }),
      refused("history-present")
    );
  });

  test("names no branch: the same head on another requestable branch reads the same start", async () => {
    const w = stored();
    const otherBranch = dispatchedFor(42, dispatchedHead, "feat/other");
    assert.deepEqual((await read(w, { desired: otherBranch })).entry, entry);
    assert.equal(await unused(w, { desired: otherBranch }), false);
  });

  test("no related record blocks or stands in for a start", async () => {
    const w = world();
    w.write(previewDispatchKey(environmentId, dispatchedHead, runtimeGeneration, historyDigest), encode(dispatchFor(desired)));
    w.write(previewChangeKey(environmentId, dispatchedHead), encode(changeFor(desired)));
    w.write(rolloutProgressKey(environmentId, dispatchedHead, "image"), encode(progressFor(desired, "image")));
    w.write(deploymentRequestKey(environmentId, dispatchedHead), encode(requestFor(desired)));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, otherRunId),
      encode(runStartFor(desired, {}, target, otherRunId)));
    w.write(previewRunStartKey(environmentId, dispatchedHead, otherGeneration, runId), entryBytes);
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

describe("readPreviewRunStart", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("returns a fresh copy the caller cannot use to change later reads", async () => {
    const w = stored();
    const first = await read(w);
    first.entry.e2e_run_id = otherRunId;
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("is undefined for a missing start", async () => {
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
    "a missing field": encode((({ intent_digest: _digest, ...rest }) => rest)(entry)),
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes]),
    "a trailing newline": new Uint8Array([...entryBytes, 0x0a]),
    "escaped but equal text": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"e2e_run_id"', '"e2e\\u005frun_id"')
    ),
    "escaped but equal run ID": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace(`"${runId}"`, `"\\u0034${runId.slice(1)}"`)
    ),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "an empty body": new Uint8Array(0),
    "another head": encode(runStartFor(dispatchedFor(42, otherHead))),
    "another PR": encode(runStartFor(dispatchedFor(43))),
    "another deployment": encode(runStartFor(desired, { deployment_id: "dpl_other42" })),
    "another generation": encode(runStartFor(desired, { generation: otherGeneration })),
    "another run": encode(runStartFor(desired, { e2e_run_id: otherRunId })),
    "another schema": encode(runStartFor(desired, { schema: "workspace-preview-run-start/v2" })),
    "a dispatch intent": encode(dispatchFor(desired)),
    "a deployment request": encode(requestFor(desired)),
    "an unsafe run ID": encode(runStartFor(desired, { e2e_run_id: "9007199254740993" })),
    "an uppercase history digest": encode(runStartFor(desired, { history_digest: digest("D") })),
    "an uppercase intent digest": encode(runStartFor(desired, { intent_digest: digest("D") })),
    "a zero intent generation": encode(runStartFor(desired, { intent_generation: "0" })),
    "an observation after the bucket created it": encode(runStartFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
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
    const dependabot = dispatchedFor(42, dispatchedHead, "dependabot/github_actions/x");
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { desired: dependabot },
      { desired: dispatchedFor(42, otherHead) },
      { target: undefined },
      { target: coverageTargetFor(desired, { head_sha: otherHead }) },
      { target: coverageTargetFor(dispatchedFor(43)) },
      { target: { ...target, extra: "x" } },
      { runId: undefined },
      { runId: Number(runId) },
      { runId: Object(runId) },
      { runId: "0" },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined, JSON.stringify(overrides));
      assert.equal(await unused(w, overrides), false, JSON.stringify(overrides));
    }
    for (const value of [undefined, null, "input"]) {
      assert.equal(await readPreviewRunStart(value), undefined);
      assert.equal(await unusedPreviewRunStart(value), false);
    }
    assert.equal(w.calls.length, 0);
  });

  test("never writes, even when handed an entry and an authorization", async () => {
    const w = world();
    let asked = false;
    assert.equal(await read(w, { entry, authorize: () => (asked = true) }), undefined);
    assert.equal(await unused(w, { entry, authorize: () => (asked = true) }), true);
    assert.equal(asked, false);
    assert.equal(w.uploads().length, 0);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });
});

describe("unusedPreviewRunStart", () => {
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
    "a longer name under the key": { [`${key}.bak`]: { live: { generation: "1600000000000001", bytes: entryBytes } } },
    "a noncanonical live object": { [key]: { live: { generation: "1600000000000001", bytes: encode({ other: "x" }) } } },
  })) {
    test(`is false with ${name}`, async () => {
      assert.equal(await unused(world({ objects })), false);
    });
  }

  test("is false for a foreign bucket project or a listing failure", async () => {
    assert.equal(await unused(world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } })), false);
    assert.equal(await unused(world({ hooks: { list: () => json(500, {}) } })), false);
  });
});

describe("storage keeps run starts apart from every other record", () => {
  const foreign = "wp-000000-42";
  const tail = `${dispatchedHead}/${runtimeGeneration}/${runId}.json`;
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));

  test("exposes exactly one run start writer and one run start history", () => {
    assert.deepEqual(writers.filter((name) => /RunStart/.test(name)), ["createPreviewRunStartRecord"]);
    assert.deepEqual(histories.filter((name) => /RunStart/.test(name)), ["readPreviewRunStartHistory"]);
  });

  test("the run start history reports both histories, soft-deleted generations included", async () => {
    const w = world({ objects: { [key]: {
      live: { generation: "1600000000000003", bytes: entryBytes },
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
      softDeleted: ["1600000000000001"],
    } } });
    assert.deepEqual(await readPreviewRunStartHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("the run start history refuses every key but exactly a run start key, without a request", async () => {
    const w = world();
    for (const name of [undefined, 42, `${key}.bak`, `preview-e2e-starts/v1/${foreign}/${tail}`,
      "preview-e2e-starts/v1/", `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/`,
      `preview-e2e-starts/v1/${environmentId}/${dispatchedHead}/${runtimeGeneration}/0.json`, ...otherKeys]) {
      await assert.rejects(readPreviewRunStartHistory({ key: name, accessToken, request: w.request }), { reason: "invalid-input" });
    }
    await assert.rejects(readPreviewRunStartHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readPreviewRunStartHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the run start writer reaches only canonical starts of the PR, head, generation and run its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [name, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [previewRunStartKey(environmentId, otherHead, runtimeGeneration, runId), entryBytes],
      [previewRunStartKey(environmentId, dispatchedHead, otherGeneration, runId), entryBytes],
      [previewRunStartKey(environmentId, dispatchedHead, runtimeGeneration, otherRunId), entryBytes],
      [previewRunStartKey(dispatchedFor(43).environment_id, dispatchedHead, runtimeGeneration, runId), entryBytes],
      [`preview-e2e-starts/v1/${foreign}/${tail}`, encode({ ...entry, environment_id: foreign })],
      [`preview-e2e-starts/v0/${environmentId}/${tail}`, entryBytes],
      [key, encode(dispatchFor(desired))],
      [key, encode(entry, 2)],
      [key, encode(runStartFor(desired, { e2e_run_id: otherRunId }))],
      [key, encode(runStartFor(desired, { intent_digest: digest("D") }))],
      [key, encode({ ...entry, head_ref: "feat/pr-42" })],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assert.deepEqual(await createPreviewRunStartRecord({ ...source, key: name, bytes }), refused("invalid-input"), String(name));
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the PR, head, generation and run by key; the
    // journal also pins the live deployment.
    const moved = encode(runStartFor(desired, { deployment_id: "dpl_other42" }));
    assert.equal((await createPreviewRunStartRecord({ ...source, key, bytes: moved })).state, "created");
  });

  test("the run start writer refuses a throwing input without a request", async () => {
    const w = world();
    const value = { key, accessToken, request: w.request, authorize: assert.fail, get bytes() { throw new Error("detail"); } };
    assert.deepEqual(await createPreviewRunStartRecord(value), refused("invalid-input"));
    assert.deepEqual(await createPreviewRunStartRecord(undefined), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("the run start writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createPreviewRunStartRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer and history refuses a run start key and run start bytes", async () => {
    const w = world();
    assert.ok(writers.includes("createPreviewRunStartRecord"));
    const dispatchKey = previewDispatchKey(environmentId, dispatchedHead, runtimeGeneration, historyDigest);
    for (const name of writers.filter((writer) => writer !== "createPreviewRunStartRecord")) {
      for (const [target, bytes] of [[key, entryBytes], [dispatchKey, entryBytes]]) {
        assert.deepEqual(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          refused("invalid-input"),
          `${name} ${target}`
        );
      }
    }
    for (const name of histories) {
      if (name === "readPreviewRunStartHistory") continue;
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary replacement and the unused check cannot target a start", async () => {
    const w = stored();
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", entryBytes), {
      reason: "invalid-scope",
    });
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
