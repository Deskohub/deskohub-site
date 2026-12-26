import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentConfirmationKey } from "./deployment-confirmation-record.mjs";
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
import { dispatchFor } from "./preview-dispatch-journal.test-utils.mjs";
import { previewRunStartKey } from "./preview-run-start-journal.mjs";
import {
  previewStatusKey,
  previewStatusReceiptKey,
  previewStatusReceiptSchema,
  readPreviewStatusReceipt,
  unusedPreviewStatusReceipt,
  writePreviewStatusReceipt,
} from "./preview-status-journal.mjs";
import {
  historyDigest,
  runtimeGeneration,
} from "./preview-status-journal.test-utils.mjs";
import { parsePreviewStatusReceiptKey } from "./preview-status-receipt.mjs";
import {
  beforeDigest,
  coverageTargetFor,
  intentDigestFor,
  intentGeneration,
  publicStatusFor,
  statusDesiredFor,
  statusDigestFor,
  statusHead,
  statusId,
  statusIntentFor,
  statusReceiptFor,
} from "./preview-status-receipt.test-utils.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const {
  createPreviewStatusReceiptRecord,
  readPreviewStatusReceiptHistory,
  replaceStoredRecord,
  unusedRecordKey,
} = storage;

const desired = statusDesiredFor();
const target = coverageTargetFor(desired);
const environmentId = desired.environment_id;
const otherHead = sha("a");
const otherGeneration = digest("f");
const otherBefore = digest("5");
const key = previewStatusReceiptKey(environmentId, statusHead, beforeDigest);
const createdAt = "2026-12-16T10:11:12.529Z";
const intent = statusIntentFor(desired);
const entry = statusReceiptFor(desired);
const entryBytes = encode(entry);

const input = (w, overrides = {}) => ({ desired, target, beforeDigest, accessToken, request: w.request, ...overrides });
const write = (w, overrides = {}) =>
  writePreviewStatusReceipt(input(w, { entry, authorize: async () => true, ...overrides }));
const read = (w, overrides = {}) => readPreviewStatusReceipt(input(w, overrides));
const unused = (w, overrides = {}) => unusedPreviewStatusReceipt(input(w, overrides));
const refused = (reason) => ({ state: "refused", reason });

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
  previewChangeKey(environmentId, statusHead),
  rolloutProgressKey(environmentId, statusHead, "image"),
  deploymentRequestKey(environmentId, statusHead),
  deploymentConfirmationKey(environmentId, statusHead),
  previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest),
  previewRunStartKey(environmentId, statusHead, runtimeGeneration, "1351"),
  previewStatusKey(environmentId, statusHead, beforeDigest),
];

describe("previewStatusReceiptKey", () => {
  test("names one status receipt of an environment at one head outside every other record and stack prefix", () => {
    assert.equal(previewStatusReceiptSchema, "workspace-preview-status-receipt/v1");
    assert.equal(
      key,
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/${beforeDigest}.json`,
    );
    const keys = [
      key,
      previewStatusReceiptKey(environmentId, otherHead, beforeDigest),
      previewStatusReceiptKey(environmentId, statusHead, otherBefore),
      previewStatusReceiptKey(statusDesiredFor(43).environment_id, statusHead, beforeDigest),
    ];
    assert.equal(new Set(keys).size, keys.length);
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parsePreviewStatusReceiptKey(key), {
      environmentId,
      headSha: statusHead,
      beforeDigest,
    });
  });

  test("throws a TypeError for anything but an environment ID, a full head SHA and a lowercase hex digest", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => previewStatusReceiptKey(value, statusHead, beforeDigest), TypeError);
    }
    for (const value of [
      undefined, "", sha("B"), statusHead.slice(1), `${statusHead}0`, Object(statusHead),
      { toString: () => statusHead },
    ]) {
      assert.throws(() => previewStatusReceiptKey(environmentId, value, beforeDigest), TypeError);
    }
    for (const value of [
      undefined, "", digest("E"), digest("g"), beforeDigest.slice(1), `${beforeDigest}0`,
      `sha256:${beforeDigest}`, Object(beforeDigest), "passed", "all", "9001",
    ]) {
      assert.throws(() => previewStatusReceiptKey(environmentId, statusHead, value), TypeError);
    }
  });

  test("parses only exactly a status receipt key", () => {
    const tail = `${statusHead}/${beforeDigest}`;
    for (const name of [
      undefined,
      42,
      `preview-e2e-status-receipts/v0/${environmentId}/${tail}.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${sha("B")}/${beforeDigest}.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/${digest("E")}.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/${digest("g")}.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/${runtimeGeneration}/${beforeDigest}.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${tail}/passed.json`,
      `preview-e2e-status-receipts/v1/${environmentId}/${tail}.json/x`,
      `preview-e2e-status-receipts/v1/${environmentId}/${tail}`,
      `preview-e2e-status-receipts/v1/${environmentId}.json`,
      `/preview-e2e-status-receipts/v1/${environmentId}/${tail}.json`,
      `preview-e2e-status-receipts/v1/x/${tail}.json`,
      ...otherKeys,
    ]) {
      assert.equal(parsePreviewStatusReceiptKey(name), undefined, String(name));
    }
  });
});

describe("writePreviewStatusReceipt", () => {
  test("creates the receipt once, authorizes just before the upload and reads it back pinned", async () => {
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

  test("stores exactly the canonical JSON in exact canonical receipt field order", async () => {
    const expectedOrder = [
      "schema",
      "repository_id",
      "pr_number",
      "environment_id",
      "head_ref",
      "head_sha",
      "deployment_id",
      "generation",
      "before_digest",
      "intent_generation",
      "intent_digest",
      "status_id",
      "status_digest",
      "observed_at",
    ];
    assert.deepEqual(Object.keys(entry), expectedOrder);
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-status-receipt/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_ref":"feat/pr-42","head_sha":"${statusHead}",` +
        `"deployment_id":"dpl_preview42","generation":"${runtimeGeneration}",` +
        `"before_digest":"${beforeDigest}","intent_generation":"${intentGeneration}",` +
        `"intent_digest":"${intentDigestFor(intent)}","status_id":"${statusId}",` +
        `"status_digest":"${statusDigestFor(publicStatusFor())}","observed_at":"2026-12-16T10:11:12.529Z"}`,
    );
  });

  test("accepts an observation at the bucket's own creation instant and refuses one a millisecond later", async () => {
    const w = world();
    const atCreation = statusReceiptFor(desired, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
    const late = statusReceiptFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" });
    assert.deepEqual(await write(world(), { entry: late }), refused("write-unconfirmed"));
  });

  test("derives the key from desired, target and beforeDigest alone and ignores supplied key, status_id, bucket, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: previewStatusKey(environmentId, statusHead, beforeDigest),
      bucket: "other-bucket",
      environmentId: statusDesiredFor(43).environment_id,
      headSha: otherHead,
      prNumber: "43",
      generation: otherGeneration,
      statusId: "9999",
      prefix: "preview-e2e-statuses/v1/",
      ref: "refs/heads/main",
      url: "https://storage.googleapis.com/x",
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
    Object.defineProperty(withGetter, "status_id", { enumerable: true, get: () => statusId });
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const targetGetter = { ...target };
    Object.defineProperty(targetGetter, "generation", { enumerable: true, get: () => runtimeGeneration });
    const dependabot = statusDesiredFor(42, statusHead, "dependabot/npm_and_yarn/x-1.2.3");
    const cases = [
      ...[
        { schema: "workspace-preview-status-receipt/v2" },
        { schema: "workspace-preview-status/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: "042" },
        { environment_id: statusDesiredFor(43).environment_id },
        { head_ref: "feat/other" },
        { head_ref: "refs/heads/feat/pr-42" },
        { head_ref: "main" },
        { head_ref: "" },
        { head_sha: otherHead },
        { head_sha: sha("B") },
        { head_sha: statusHead.slice(0, 7) },
        { deployment_id: "dpl_other42" },
        { deployment_id: "dpl_" },
        { deployment_id: "preview42" },
        { generation: otherGeneration },
        { generation: digest("E") },
        { generation: runtimeGeneration.slice(1) },
        { before_digest: otherBefore },
        { before_digest: digest("F") },
        { before_digest: `${beforeDigest}0` },
        ...["intent_generation", "status_id"].flatMap((field) => [
          { [field]: "0" }, { [field]: "01" }, { [field]: "-1" }, { [field]: "1.5" }, { [field]: " 1" },
          { [field]: "1e3" }, { [field]: "1".repeat(21) }, { [field]: "" }, { [field]: 321 },
        ]),
        // status_id is a canonical positive GitHub ID (safe integer range).
        { status_id: "9007199254740992" },
        { status_id: "18446744073709551615" },
        ...["intent_digest", "status_digest"].flatMap((field) => [
          { [field]: digest("D") },
          { [field]: digest("g") },
          { [field]: digest("8").slice(1) },
          { [field]: `${digest("8")}0` },
          { [field]: `sha256:${digest("8")}` },
          { [field]: "" },
        ]),
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.529+00:00" },
        { observed_at: "2026-02-30T10:11:12.529Z" },
        { observed_at: 1765879872529 },
        { extra: "x" },
        { description: "Protected preview E2E passed" },
        { target_url: "https://github.com/example/repo/actions/runs/9001" },
        { state: "success" },
        { token: accessToken },
        { url: "https://example.invalid" },
      ].map((overrides) => ({ entry: statusReceiptFor(desired, overrides) })),
      { entry: statusReceiptFor(statusDesiredFor(43)) },
      { entry: statusReceiptFor(statusDesiredFor(42, otherHead)) },
      { entry: statusReceiptFor(statusDesiredFor(42, statusHead, "feat/other")) },
      { entry: intent },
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
      { entry: null },
      { desired: statusDesiredFor(43) },
      { desired: statusDesiredFor(42, otherHead) },
      { desired: statusDesiredFor(42, statusHead, "feat/other") },
      { desired: dependabot, entry: statusReceiptFor(dependabot) },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
      { desired: environmentId },
      { target: coverageTargetFor(desired, { deployment_id: "dpl_other42" }) },
      { target: coverageTargetFor(desired, { generation: otherGeneration }) },
      { target: coverageTargetFor(desired, { head_sha: otherHead }) },
      { target: coverageTargetFor(desired, { pr_number: "43" }) },
      { target: coverageTargetFor(statusDesiredFor(43)) },
      { target: coverageTargetFor(desired, { generation: digest("E") }) },
      { target: coverageTargetFor(desired, { deployment_id: "preview42" }) },
      { target: { ...target, extra: "x" } },
      { target: { ...target, pr_number: 42 } },
      { target: (({ generation: _generation, ...rest }) => rest)(target) },
      { target: targetGetter },
      { target: new Proxy({ ...target }, {}) },
      { target: undefined },
      { target: JSON.stringify(target) },
      { beforeDigest: otherBefore },
      { beforeDigest: digest("F") },
      { beforeDigest: beforeDigest.slice(1) },
      { beforeDigest: Object(beforeDigest) },
      { beforeDigest: undefined },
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
      assert.deepEqual(
        await write(w, { authorize, ...overrides }),
        refused("invalid-input"),
        `${index} ${JSON.stringify(overrides)}`,
      );
      assert.equal(w.calls.length, 0, JSON.stringify(overrides));
      assert.equal(asked, false);
    }
    for (const value of [undefined, null, "input", [entry]]) {
      assert.deepEqual(await writePreviewStatusReceipt(value), refused("invalid-input"));
    }
  });

  test("a receipt on the longest branch with the longest deployment ID stays within the size limit", async () => {
    const longDesired = statusDesiredFor(42, statusHead, `feat/${"x".repeat(195)}`);
    const longTarget = coverageTargetFor(longDesired, { deployment_id: `dpl_${"x".repeat(64)}` });
    const long = statusReceiptFor(longDesired, {}, { target: longTarget });
    assert.ok(encode(long).byteLength <= 4 * 1024);
    assert.equal(
      (await write(world(), { desired: longDesired, target: longTarget, entry: long })).state,
      "created",
    );
  });

  test("a later deployment or runtime generation on the same beforeDigest is not this receipt's target, yet the key remains taken", async () => {
    const w = stored();
    for (const moved of [
      coverageTargetFor(desired, { deployment_id: "dpl_other42" }),
      coverageTargetFor(desired, { generation: otherGeneration }),
    ]) {
      assert.equal(await read(w, { target: moved }), undefined);
      assert.equal(await unused(w, { target: moved }), false);
      assert.deepEqual(
        await write(w, {
          target: moved,
          entry: statusReceiptFor(desired, {}, { target: moved }),
          authorize: assert.fail,
        }),
        refused("history-present"),
      );
    }
  });

  test("throwing getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "status_id", { enumerable: true, get: () => { throw new Error("detail"); } });
    const proxy = new Proxy({ ...entry }, { ownKeys: () => { throw new Error("detail"); } });
    const throwingTarget = new Proxy({ ...target }, { ownKeys: () => { throw new Error("detail"); } });
    const base = input(w, { entry, authorize: assert.fail });
    for (const value of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, target: throwingTarget },
      { ...base, get accessToken() { throw new Error("detail"); } },
      { ...base, get beforeDigest() { throw new Error("detail"); } },
      { ...base, get target() { throw new Error("detail"); } },
      {
        accessToken,
        request: w.request,
        entry,
        target,
        beforeDigest,
        authorize: assert.fail,
        get desired() { throw new Error("detail"); },
      },
    ]) {
      assert.deepEqual(await writePreviewStatusReceipt(value), refused("invalid-input"));
    }
    assert.equal(w.calls.length, 0);
  });

  test("reads each input once and copies desired, target, beforeDigest and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableTarget = { ...target };
    const mutableEntry = { ...entry };
    const reads = { desired: 0, target: 0, beforeDigest: 0 };
    const value = {
      get desired() {
        reads.desired++;
        return mutableDesired;
      },
      get target() {
        reads.target++;
        return mutableTarget;
      },
      get beforeDigest() {
        reads.beforeDigest++;
        return beforeDigest;
      },
      accessToken,
      request: w.request,
      entry: mutableEntry,
      authorize: async () => true,
    };
    const pending = writePreviewStatusReceipt(value);
    mutableEntry.status_id = "999999999";
    mutableEntry.before_digest = otherBefore;
    mutableTarget.generation = otherGeneration;
    mutableTarget.deployment_id = "dpl_other42";
    mutableDesired.version.head_sha = otherHead;
    mutableDesired.branch.head_ref = "feat/other";
    value.entry = statusReceiptFor(statusDesiredFor(43));
    assert.equal((await pending).state, "created");
    assert.deepEqual(reads, { desired: 1, target: 1, beforeDigest: 1 });
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  test("an entry edited while authority decides still stores the copy taken before the first await", async () => {
    const w = world();
    const mutableEntry = { ...entry };
    const authorize = async () => {
      mutableEntry.status_id = "999999999";
      mutableEntry.intent_generation = "1700000000000099";
      return true;
    };
    assert.equal((await write(w, { entry: mutableEntry, authorize })).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.deepEqual((await read(w)).entry, entry);
  });

  for (const [name, authorize] of [
    ["false", async () => false],
    ["the string true", async () => "true"],
    ["a boxed true", async () => Object(true)],
    ["undefined", async () => undefined],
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
    ["a live receipt", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent receipt", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["only a soft-deleted receipt", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single receipt: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assert.deepEqual(await write(w, { authorize: async () => (asked = true) }), refused("history-present"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("a foreign bucket before authorization cannot receive a receipt", async () => {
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

  test("lets exactly one of two writers racing on the same beforeDigest proceed without retry", async () => {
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
    const rival = statusReceiptFor(desired, {
      status_id: "5000000002",
      status_digest: statusDigestFor(publicStatusFor({ id: "5000000002" })),
    });
    const results = await Promise.all([
      write(w, { authorize }),
      write(w, { authorize, entry: rival }),
    ]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
    assert.equal(w.uploads().length, 2);
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("name") === key));
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual(w.at(key).noncurrent, []);
  });

  test("an uncertain lost reply is never replayed; a later read finds what the bucket kept and blocks a duplicate write", async () => {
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
    "an upload naming another beforeDigest key": {
      upload: () => json(200, {
        bucket, name: previewStatusReceiptKey(environmentId, statusHead, otherBefore), generation: "1700000000000009",
      }),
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

  test("keeps every PR, head and pre-POST status history apart", async () => {
    const w = world();
    const nextHead = statusDesiredFor(42, sha("d"));
    const otherPr = statusDesiredFor(43);
    assert.equal((await write(w)).state, "created");
    const siblings = [
      { desired: nextHead, target: coverageTargetFor(nextHead) },
      { desired: otherPr, target: coverageTargetFor(otherPr) },
      { beforeDigest: otherBefore },
    ];
    for (const sibling of siblings) {
      assert.equal(await read(w, sibling), undefined);
      assert.equal(await unused(w, sibling), true);
      assert.deepEqual(await write(w, sibling), refused("invalid-input"));
    }
    const entries = [
      statusReceiptFor(nextHead),
      statusReceiptFor(otherPr),
      statusReceiptFor(desired, {}, { target, before: otherBefore }),
    ];
    for (const [index, sibling] of siblings.entries()) {
      assert.equal((await write(w, { ...sibling, entry: entries[index] })).state, "created");
      assert.deepEqual((await read(w, sibling)).entry, entries[index]);
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key,
      previewStatusReceiptKey(environmentId, sha("d"), beforeDigest),
      previewStatusReceiptKey(otherPr.environment_id, statusHead, beforeDigest),
      previewStatusReceiptKey(environmentId, statusHead, otherBefore),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("no related record (including its own status intent) blocks or stands in for a status receipt", async () => {
    const w = world();
    w.write(previewStatusKey(environmentId, statusHead, beforeDigest), encode(intent));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(
      previewStatusReceiptKey(environmentId, statusHead, otherBefore),
      encode(statusReceiptFor(desired, {}, { target, before: otherBefore })),
    );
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

describe("readPreviewStatusReceipt", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing receipt", async () => {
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
      new TextDecoder().decode(entryBytes).replace('"status_id"', '"status\\u005fid"'),
    ),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(statusReceiptFor(statusDesiredFor(42, otherHead))),
    "another PR": encode(statusReceiptFor(statusDesiredFor(43))),
    "another branch": encode(statusReceiptFor(statusDesiredFor(42, statusHead, "feat/other"))),
    "another deployment": encode(statusReceiptFor(desired, { deployment_id: "dpl_other42" })),
    "another generation": encode(statusReceiptFor(desired, { generation: otherGeneration })),
    "another before_digest": encode(statusReceiptFor(desired, { before_digest: otherBefore })),
    "another schema": encode(statusReceiptFor(desired, { schema: "workspace-preview-status-receipt/v2" })),
    "a status intent": encode(intent),
    "an unsafe status_id": encode(statusReceiptFor(desired, { status_id: "9007199254740993" })),
    "an uppercase intent_digest": encode(statusReceiptFor(desired, { intent_digest: digest("D") })),
    "an uppercase status_digest": encode(statusReceiptFor(desired, { status_digest: digest("D") })),
    "an observation after the bucket created it": encode(statusReceiptFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("is undefined for bad input, without a request", async () => {
    const w = stored();
    const dependabot = statusDesiredFor(42, statusHead, "dependabot/github_actions/x");
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { desired: dependabot },
      { desired: statusDesiredFor(42, otherHead) },
      { target: undefined },
      { target: coverageTargetFor(desired, { head_sha: otherHead }) },
      { target: coverageTargetFor(statusDesiredFor(43)) },
      { target: { ...target, extra: "x" } },
      { beforeDigest: undefined },
      { beforeDigest: digest("G") },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined, JSON.stringify(overrides));
      assert.equal(await unused(w, overrides), false, JSON.stringify(overrides));
    }
    for (const value of [undefined, null, "input"]) {
      assert.equal(await readPreviewStatusReceipt(value), undefined);
      assert.equal(await unusedPreviewStatusReceipt(value), false);
    }
    assert.equal(w.calls.length, 0);
  });
});

describe("unusedPreviewStatusReceipt", () => {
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
  })) {
    test(`is false with ${name}`, async () => {
      assert.equal(await unused(world({ objects })), false);
    });
  }

  test("is false for a foreign bucket project", async () => {
    assert.equal(
      await unused(world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } })),
      false,
    );
  });
});

describe("storage keeps status receipts apart from every other record", () => {
  const foreign = "wp-000000-42";
  const tail = `${statusHead}/${beforeDigest}.json`;
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));

  test("exposes status intent and status receipt writers and histories", () => {
    assert.deepEqual(
      writers.filter((name) => /Status/.test(name)).sort(),
      ["createPreviewStatusReceiptRecord", "createPreviewStatusRecord"],
    );
    assert.deepEqual(
      histories.filter((name) => /Status/.test(name)).sort(),
      ["readPreviewStatusHistory", "readPreviewStatusReceiptHistory"],
    );
  });

  test("the status receipt history reports both histories, soft-deleted generations included", async () => {
    const w = world({
      objects: {
        [key]: {
          live: { generation: "1600000000000003", bytes: entryBytes },
          noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
          softDeleted: ["1600000000000001"],
        },
      },
    });
    assert.deepEqual(await readPreviewStatusReceiptHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("the status receipt history refuses every key but exactly a status receipt key, without a request", async () => {
    const w = world();
    for (const name of [
      undefined,
      42,
      `${key}.bak`,
      `preview-e2e-status-receipts/v1/${foreign}/${tail}`,
      "preview-e2e-status-receipts/v1/",
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/`,
      `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/${runtimeGeneration}/${beforeDigest}.json`,
      ...otherKeys,
    ]) {
      await assert.rejects(readPreviewStatusReceiptHistory({ key: name, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readPreviewStatusReceiptHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readPreviewStatusReceiptHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the status receipt writer reaches only canonical receipts of the PR, head and beforeDigest its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [name, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [previewStatusReceiptKey(environmentId, otherHead, beforeDigest), entryBytes],
      [previewStatusReceiptKey(environmentId, statusHead, otherBefore), entryBytes],
      [previewStatusReceiptKey(statusDesiredFor(43).environment_id, statusHead, beforeDigest), entryBytes],
      [`preview-e2e-status-receipts/v1/${foreign}/${tail}`, encode({ ...entry, environment_id: foreign })],
      [`preview-e2e-status-receipts/v0/${environmentId}/${tail}`, entryBytes],
      [key, encode(intent)],
      [key, encode(dispatchFor(desired))],
      [key, encode(requestFor(desired))],
      [key, encode(entry, 2)],
      [key, encode(statusReceiptFor(desired, { head_ref: "main" }))],
      [key, encode(statusReceiptFor(desired, { status_id: "0" }))],
      [key, encode(statusReceiptFor(statusDesiredFor(42, statusHead, "dependabot/npm_and_yarn/x")))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assert.deepEqual(
        await createPreviewStatusReceiptRecord({ ...source, key: name, bytes }),
        refused("invalid-input"),
        String(name),
      );
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    const movedTarget = coverageTargetFor(desired, { deployment_id: "dpl_other42", generation: otherGeneration });
    const moved = encode(statusReceiptFor(statusDesiredFor(42, statusHead, "feat/other"), {}, { target: movedTarget }));
    assert.equal((await createPreviewStatusReceiptRecord({ ...source, key, bytes: moved })).state, "created");
  });

  test("the status receipt writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createPreviewStatusReceiptRecord({
      key, accessToken, request: w.request, authorize: () => true, bytes,
    });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer and history refuses a status receipt key and status receipt bytes", async () => {
    const w = world();
    assert.ok(writers.includes("createPreviewStatusReceiptRecord"));
    const intentKey = previewStatusKey(environmentId, statusHead, beforeDigest);
    for (const name of writers.filter((writer) => writer !== "createPreviewStatusReceiptRecord")) {
      for (const [targetKey, bytes] of [[key, entryBytes], [intentKey, entryBytes]]) {
        assert.deepEqual(
          await storage[name]({ key: targetKey, accessToken, request: w.request, authorize: assert.fail, bytes }),
          refused("invalid-input"),
          `${name} ${targetKey}`,
        );
      }
    }
    for (const name of histories) {
      if (name === "readPreviewStatusReceiptHistory") continue;
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary replacement and the unused check cannot target a status receipt", async () => {
    const w = stored();
    await assert.rejects(
      replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", entryBytes),
      { reason: "invalid-scope" },
    );
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
