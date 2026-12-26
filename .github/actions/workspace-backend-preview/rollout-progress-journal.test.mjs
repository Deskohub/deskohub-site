import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { releaseFor } from "./approval-release.test-utils.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentBindingKey } from "./deployment-binding-record.mjs";
import { deploymentConfirmationKey } from "./deployment-confirmation-record.mjs";
import { deploymentRequestKey } from "./deployment-request-record.mjs";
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
import { changeFor, incomingFor, incomingHead, outgoingHead } from "./preview-change-journal.test-utils.mjs";
import { previewDispatchKey } from "./preview-dispatch-record.mjs";
import { previewMigrationKey } from "./preview-migration-record.mjs";
import { previewRunStartKey } from "./preview-run-start-record.mjs";
import { previewStatusKey } from "./preview-status-record.mjs";
import { previewStatusReceiptKey } from "./preview-status-receipt.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import {
  readRolloutProgress,
  rolloutProgressKey,
  rolloutProgressSchema,
  rolloutProgressSteps,
  unusedRolloutProgress,
  writeRolloutProgress,
} from "./rollout-progress-journal.mjs";
import { changeGeneration, progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { parseRolloutProgressKey } from "./rollout-progress-record.mjs";
import { repositoryId } from "./target.mjs";

const { createRolloutProgressRecord, readRolloutProgressHistory, replaceStoredRecord, unusedRecordKey } = storage;

const desired = incomingFor();
const environmentId = desired.environment_id;
const step = "api";
const key = rolloutProgressKey(environmentId, incomingHead, step);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = progressFor(desired, step);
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
  writeRolloutProgress({ desired, step, accessToken, request: w.request, entry, authorize: async () => true, ...overrides });
const read = (w, overrides = {}) => readRolloutProgress({ desired, step, accessToken, request: w.request, ...overrides });
const unused = (w, overrides = {}) => unusedRolloutProgress({ desired, step, accessToken, request: w.request, ...overrides });

const assertRefused = (result, reason) => {
  assert.deepEqual(result, { state: "refused", reason });
  assert.ok(reasons.has(result.reason));
};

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

const answer = (status, body) => () => json(status, body);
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
  previewChangeKey(environmentId, incomingHead),
];

describe("rolloutProgressKey", () => {
  test("lists the rollout steps in rollout order as frozen primitive strings", () => {
    assert.deepEqual(rolloutProgressSteps, [
      "image", "tasks-worker", "scheduler-worker", "api", "api-access", "frontend-access", "publishing",
    ]);
    assert.ok(Object.isFrozen(rolloutProgressSteps));
    assert.ok(rolloutProgressSteps.every((name) => typeof name === "string"));
    assert.equal(rolloutProgressSchema, "workspace-preview-rollout/v1");
  });

  test("names one step of one incoming head of one environment outside every other record and stack prefix", () => {
    assert.equal(key, `preview-rollouts/v1/${environmentId}/${incomingHead}/api.json`);
    const keys = [
      ...rolloutProgressSteps.map((name) => rolloutProgressKey(environmentId, incomingHead, name)),
      ...rolloutProgressSteps.map((name) => rolloutProgressKey(environmentId, outgoingHead, name)),
      ...rolloutProgressSteps.map((name) => rolloutProgressKey(incomingFor(43).environment_id, incomingHead, name)),
    ];
    assert.equal(new Set(keys).size, keys.length);
    for (const name of keys) {
      // No key is a listing prefix of another.
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    for (const name of rolloutProgressSteps) {
      assert.deepEqual(parseRolloutProgressKey(rolloutProgressKey(environmentId, incomingHead, name)), {
        environmentId, headSha: incomingHead, step: name,
      });
    }
  });

  test("throws a TypeError for anything but an environment ID, a full lowercase head SHA and a step", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => rolloutProgressKey(value, incomingHead, step), TypeError);
    }
    for (const value of [undefined, "", sha("B"), incomingHead.slice(1), `${incomingHead}0`, `../${incomingHead}`,
      incomingHead.slice(0, 16), [incomingHead], { toString: () => incomingHead }, Object(incomingHead)]) {
      assert.throws(() => rolloutProgressKey(environmentId, value, step), TypeError);
    }
    for (const value of [undefined, "", "API", "api ", "api/x", "../api", "api.json", "worker", "image-repository",
      "toString", "constructor", ["api"], Object("api"), { toString: () => "api" }, 3]) {
      assert.throws(() => rolloutProgressKey(environmentId, incomingHead, value), TypeError);
    }
  });

  test("parses only exactly a rollout progress key", () => {
    for (const name of [
      undefined,
      42,
      `preview-rollouts/v0/${environmentId}/${incomingHead}/api.json`,
      `preview-rollouts/v1/${environmentId}/${sha("B")}/api.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/API.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/worker.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/api.json/x`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/api/x.json`,
      `preview-rollouts/v1/${environmentId}/x/${incomingHead}/api.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}.json`,
      `preview-rollouts/v1/${environmentId}.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/api`,
      `/preview-rollouts/v1/${environmentId}/${incomingHead}/api.json`,
      `preview-rollouts/v1/wp-000000-42/${incomingHead}/api.json`.replace("wp-000000-42", "WP-1"),
      ...otherKeys,
    ]) {
      assert.equal(parseRolloutProgressKey(name), undefined, String(name));
    }
  });
});

describe("writeRolloutProgress", () => {
  for (const name of rolloutProgressSteps) {
    test(`creates the ${name} step once, authorizes just before the upload and reads it back pinned`, async () => {
      const w = world();
      const progress = progressFor(desired, name);
      const asked = [];
      const result = await write(w, { step: name, entry: progress, authorize: async () => (asked.push(shapes(w)), true) });
      assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
      assert.deepEqual(asked, [["list versions", "list softDeleted", "bucket"]]);
      assert.deepEqual(shapes(w), [
        "list versions", "list softDeleted", "bucket", "POST upload",
        "list versions", "list softDeleted", "bucket", "metadata", "media", "list versions", "list softDeleted",
      ]);
      const stepKey = rolloutProgressKey(environmentId, incomingHead, name);
      const [upload] = w.uploads();
      assert.deepEqual(Object.fromEntries(upload.url.searchParams), {
        uploadType: "media",
        name: stepKey,
        ifGenerationMatch: "0",
        fields: "bucket,name,generation",
      });
      assert.deepEqual(upload.bytes, encode(progress));
      const pinned = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
      assert.equal(pinned.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
      for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
        assert.equal(url.searchParams.get("prefix"), stepKey);
      }
      assert.ok(w.calls.every(({ url }) => url.pathname.includes(`/b/${bucket}`)));
      assert.deepEqual(await read(w, { step: name }), { generation: "1700000000000001", createdAt, entry: progress });
      assert.equal(await unused(w, { step: name }), false);
    });
  }

  test("stores exactly the canonical JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-rollout/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_sha":"${incomingHead}","step":"api",` +
        `"change_generation":"${changeGeneration}","previous_generation":"1710000000000002",` +
        `"build_generation":"1690000000000001","change_digest":"${digest("4")}",` +
        `"before_digest":"${digest("5")}","after_digest":"${digest("6")}",` +
        `"image_digest":"sha256:${digest("7")}","workflow_id":"321","run_id":"9001","run_attempt":"1",` +
        `"controller_sha":"${sha("c")}","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts an observation at the bucket's own creation instant", async () => {
    const w = world();
    const atCreation = progressFor(desired, step, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
  });

  test("derives the key from desired and step alone and ignores any supplied key, target, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: previewChangeKey(environmentId, incomingHead), bucket: "other-bucket",
      environmentId: incomingFor(43).environment_id, headSha: outgoingHead, prNumber: "43",
      ref: "refs/heads/main", url: "https://storage.googleapis.com/x", target: { limit: 1 },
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
    const inherited = Object.create(entry);
    const withGetter = { ...entry };
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const withSymbol = { ...entry, [Symbol("extra")]: "x" };
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const nullPrototype = Object.assign(Object.create(null), entry);
    const decimals = ["change_generation", "previous_generation", "build_generation", "workflow_id", "run_id"];
    const hexDigests = ["change_digest", "before_digest", "after_digest"];
    const cases = [
      ...[
        { schema: "workspace-preview-rollout/v2" },
        { schema: "workspace-preview-change/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: 42 },
        { pr_number: "042" },
        { environment_id: otherDesired.environment_id },
        { environment_id: "wp-000000-42" },
        // The incoming head is exactly the one desired names.
        { head_sha: outgoingHead },
        { head_sha: sha("B") },
        { head_sha: incomingHead.slice(1) },
        // The step is exactly the one the caller names.
        { step: "tasks-worker" },
        { step: "image" },
        { step: "API" },
        { step: "" },
        ...decimals.flatMap((field) => [
          { [field]: "0" },
          { [field]: "01" },
          { [field]: "-1" },
          { [field]: "+1" },
          { [field]: "1.5" },
          { [field]: " 1" },
          { [field]: "1".repeat(21) },
          { [field]: "" },
          { [field]: 1690000000000001 },
        ]),
        // Only the image step starts at the change's own generation.
        { previous_generation: changeGeneration },
        ...hexDigests.flatMap((field) => [
          { [field]: digest("A") },
          { [field]: digest("1").slice(1) },
          { [field]: `${digest("1")}0` },
          { [field]: `sha256:${digest("1")}` },
          { [field]: digest("g") },
          { [field]: "" },
        ]),
        // A step changes what it touched.
        { after_digest: digest("5") },
        { image_digest: digest("7") },
        { image_digest: `sha256:${digest("A")}` },
        { image_digest: `sha256:${digest("7").slice(1)}` },
        { image_digest: `SHA256:${digest("7")}` },
        { image_digest: `sha512:${digest("7")}` },
        { image_digest: `sha256:${digest("7")}\n` },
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
      ].map((overrides) => ({ entry: progressFor(desired, step, overrides) })),
      // The image step must start at the change's own generation.
      { step: "image", entry: progressFor(desired, "image", { previous_generation: "1710000000000002" }) },
      { step: "image", entry: progressFor(desired, "image", { change_generation: "1710000000000002" }) },
      { step: "image", entry: progressFor(desired, "image", { before_digest: digest("6") }) },
      // Every step is bound to the step the caller names.
      ...rolloutProgressSteps.filter((name) => name !== step)
        .flatMap((name) => [{ step: name }, { entry: progressFor(desired, name) }]),
      { entry: progressFor(otherDesired, step) },
      { entry: progressFor(incomingFor(42, outgoingHead), step) },
      { entry: changeFor(desired) },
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
      { step: undefined },
      { step: "API" },
      { step: "worker" },
      { step: "toString" },
      { step: "image-repository" },
      { step: Object(step) },
      { step: [step] },
      { step: { toString: () => step } },
      { desired: otherDesired },
      // The outgoing head's desired environment cannot carry the incoming step.
      { desired: incomingFor(42, outgoingHead) },
      { desired: changedDesired },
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
      assertRefused(await writeRolloutProgress(input), "invalid-input");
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
    const base = { desired, step, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry, get accessToken() { throw new Error("detail"); } },
      { ...base, entry, get step() { throw new Error("detail"); } },
      { accessToken, step, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
      { desired, step, accessToken, request: w.request, authorize: assert.fail, get entry() { throw new Error("detail"); } },
    ]) {
      assert.deepEqual(await writeRolloutProgress(input), { state: "refused", reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
  });

  test("reads each input once and copies desired, step and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableEntry = { ...entry };
    const reads = { desired: 0, step: 0 };
    const input = {
      get desired() {
        reads.desired++;
        return mutableDesired;
      },
      get step() {
        reads.step++;
        return reads.step === 1 ? step : "publishing";
      },
      accessToken,
      request: w.request,
      entry: mutableEntry,
      authorize: async () => true,
    };
    const pending = writeRolloutProgress(input);
    mutableEntry.after_digest = digest("f");
    mutableEntry.step = "publishing";
    mutableDesired.version.head_sha = sha("d");
    mutableDesired.resources.pr_number = "43";
    input.entry = progressFor(incomingFor(43), "publishing");
    assert.equal((await pending).state, "created");
    assert.deepEqual(reads, { desired: 1, step: 1 });
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  for (const [name, authorize] of [
    ["false", async () => false],
    ["the string true", async () => "true"],
    ["one", async () => 1],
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
    ["a live record", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent record", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["a soft-deleted record", { softDeleted: ["1600000000000001"] }],
    ["a soft-deleted generation beside a live one", {
      live: { generation: "1600000000000002", bytes: entryBytes }, softDeleted: ["1600000000000001"],
    }],
  ]) {
    test(`keeps the single record: refuses beside ${name} without authorization or upload`, async () => {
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

  test("a foreign bucket before authorization cannot receive a record", async () => {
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
    "a redirect": () => new Response(null, { status: 307, headers: { location: "https://example.invalid" } }),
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
    "another step's key": () =>
      json(200, { bucket, name: rolloutProgressKey(environmentId, incomingHead, "api-access"), generation: "1700000000000009" }),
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

  test("a lost upload is never replayed and leaves a record a later operator can verify", async () => {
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

  test("a lost upload that stored nothing leaves the key unused", async () => {
    const w = world({ hooks: { upload: () => { throw new TypeError("socket hang up"); } } });
    assertRefused(await write(w), "write-unconfirmed");
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), true);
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
      media: (_call, entryState) => media(entryState, "1700000000000002"),
    },
    "readback content differing from the upload": {
      media: (_call, entryState) => media(entryState, entryState.live.generation, encode(entry, 1)),
    },
    "a redirected readback": {
      media: () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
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
        const reply = media(entryState);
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

  test("lets exactly one of two conflicting writers create the record", async () => {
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
    const rival = progressFor(desired, step, { after_digest: digest("8") });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), { state: "refused", reason: "write-conflict" });
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? entry : rival);
  });

  test("keeps every step, every incoming head of a PR, and two PRs at the same head apart", async () => {
    const w = world();
    const nextHead = incomingFor(42, sha("d"));
    const otherPr = incomingFor(43);
    assert.equal(otherPr.version.head_sha, desired.version.head_sha);
    assert.equal((await write(w)).state, "created");
    const siblings = [
      ...rolloutProgressSteps.filter((name) => name !== step).map((name) => ({ desired, step: name })),
      ...rolloutProgressSteps.map((name) => ({ desired: nextHead, step: name })),
      ...rolloutProgressSteps.map((name) => ({ desired: otherPr, step: name })),
      ...rolloutProgressSteps.map((name) => ({ desired: incomingFor(42, outgoingHead), step: name })),
    ];
    for (const sibling of siblings) {
      assert.equal(await read(w, sibling), undefined);
      assert.equal(await unused(w, sibling), true);
    }
    // The same record cannot stand in for a sibling.
    assertRefused(await write(w, { desired: otherPr }), "invalid-input");
    assertRefused(await write(w, { desired: nextHead }), "invalid-input");
    assertRefused(await write(w, { step: "api-access" }), "invalid-input");
    for (const sibling of [
      { step: "api-access", entry: progressFor(desired, "api-access") },
      { step: "image", entry: progressFor(desired, "image") },
      { desired: nextHead, entry: progressFor(nextHead, step) },
      { desired: otherPr, entry: progressFor(otherPr, step) },
    ]) {
      assert.equal((await write(w, sibling)).state, "created");
      assert.deepEqual((await read(w, sibling)).entry, sibling.entry);
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key,
      rolloutProgressKey(environmentId, incomingHead, "api-access"),
      rolloutProgressKey(environmentId, incomingHead, "image"),
      rolloutProgressKey(environmentId, sha("d"), step),
      rolloutProgressKey(otherPr.environment_id, incomingHead, step),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("no preview change, closure receipt, approval release or other record blocks or stands in for progress", async () => {
    const w = world();
    w.write(previewChangeKey(environmentId, incomingHead), encode(changeFor(desired)));
    w.write(drainReceiptKey(environmentId), encode(receiptFor(desired)));
    w.write(approvalReleaseKey(environmentId), encode(releaseFor("42", { head_sha: incomingHead })));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(rolloutProgressKey(environmentId, outgoingHead, step), encode(progressFor(incomingFor(42, outgoingHead), step)));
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

describe("readRolloutProgress", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(Object.keys(found.entry), Object.keys(entry));
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    const pinned = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(pinned.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing record", async () => {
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
    "another step's record": encode(progressFor(desired, "api-access")),
    "another head": encode(progressFor(incomingFor(42, outgoingHead), step)),
    "another PR": encode(progressFor(incomingFor(43), step)),
    "another schema": encode(progressFor(desired, step, { schema: "workspace-preview-rollout/v2" })),
    "a preview change": encode(changeFor(desired)),
    "a drain receipt": encode(receiptFor(desired)),
    "a second run attempt": encode(progressFor(desired, step, { run_attempt: "2" })),
    "an uppercase digest": encode(progressFor(desired, step, { after_digest: digest("A") })),
    "a bare image digest": encode(progressFor(desired, step, { image_digest: digest("7") })),
    "an unchanged digest": encode(progressFor(desired, step, { after_digest: digest("5") })),
    "a later step at the change's generation": encode(progressFor(desired, step, { previous_generation: changeGeneration })),
    "an observation after the bucket created it": encode(progressFor(desired, step, { observed_at: "2026-12-16T10:11:12.530Z" })),
    "a whole-second observation": encode(progressFor(desired, step, { observed_at: "2026-12-16T10:11:12Z" })),
  })) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("is undefined for an image record that does not start at the change's generation", async () => {
    const w = world();
    const imageKey = rolloutProgressKey(environmentId, incomingHead, "image");
    w.write(imageKey, encode(progressFor(desired, "image", { previous_generation: "1710000000000002" })));
    assert.equal(await read(w, { step: "image" }), undefined);
  });

  test("is undefined for a record stored under another step's key", async () => {
    for (const name of rolloutProgressSteps.filter((other) => other !== step)) {
      const w = stored(entryBytes, rolloutProgressKey(environmentId, incomingHead, name));
      assert.equal(await read(w, { step: name }), undefined, name);
      assert.equal(await read(w), undefined);
    }
  });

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
    "content of another generation": { media: (_call, entryState) => media(entryState, "1700000000000002") },
    "tampered content": {
      media: (_call, entryState) => media(entryState, entryState.live.generation,
        new TextEncoder().encode(new TextDecoder().decode(entryBytes).replace('"run_id":"9001"', '"run_id":"9002" '))),
    },
    "content of another step": {
      media: (_call, entryState) => media(entryState, entryState.live.generation, encode(progressFor(desired, "api-access"))),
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
        const reply = media(entryState);
        store(key, entryBytes);
        return reply;
      },
    },
    "a soft delete between content and listing": {
      media: (_call, entryState, { at }) => {
        const reply = media(entryState);
        at(key).softDeleted.push("1600000000000001");
        return reply;
      },
    },
    "a stored history naming only another generation": {
      list: (flag) => (flag === "versions" ? json(200, { items: [{ bucket, name: key, generation: "1700000000000002" }] }) : undefined),
    },
    "a stored history naming an extra generation": {
      list: (flag) => (flag === "versions"
        ? json(200, { items: [{ bucket, name: key, generation: "1600000000000001" }, { bucket, name: key, generation: "1700000000000001" }] })
        : undefined),
    },
    "a soft-deleted history alone naming a generation": {
      list: (flag) => (flag === "softDeleted" ? json(200, { items: [{ bucket, name: key, generation: "1600000000000001" }] }) : undefined),
    },
    "an incomplete soft-deleted history": {
      list: (flag) => (flag === "softDeleted" ? json(200, { nextPageToken: "page-2" }) : undefined),
    },
    "an empty stored history": { list: (flag) => (flag === "versions" ? json(200, {}) : undefined) },
    "a redirect": {
      media: () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
    },
    "a redirected listing": {
      list: () => new Response(null, { status: 301, headers: { location: "https://example.invalid" } }),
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
      { step: undefined },
      { step: "API" },
      { step: Object(step) },
      { step: [step] },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await readRolloutProgress(input), undefined);
    assert.equal(
      await readRolloutProgress({ step, accessToken, request: w.request, get desired() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(
      await readRolloutProgress({ desired, accessToken, request: w.request, get step() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("ignores records under an older or foreign layout", async () => {
    const w = world();
    for (const name of [
      `preview-rollouts/v0/${environmentId}/${incomingHead}/${step}.json`,
      `preview-rollouts/${environmentId}/${incomingHead}/${step}.json`,
      `preview-rollouts/v1/${environmentId}/${step}.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead.toUpperCase()}/${step}.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead.slice(0, 16)}/${step}.json`,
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

describe("unusedRolloutProgress", () => {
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
    "a redirected bucket": { bucket: () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }) },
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
      { step: undefined },
      { step: "worker" },
      { accessToken: 42 },
      { request: "fetch" },
    ]) {
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await unusedRolloutProgress(input), false);
    assert.equal(
      await unusedRolloutProgress({ desired, step, request: w.request, get accessToken() { throw new Error("detail"); } }),
      false
    );
    assert.equal(w.calls.length, 0);
  });
});

describe("storage keeps rollout progress apart from every other record", () => {
  const foreign = "wp-000000-42";
  // Every write-once history reader with one key of its own kind. A new
  // reader must be placed here, so the pairwise check covers it.
  const historyKeys = {
    readDrainHistory: drainReceiptKey(environmentId),
    readConfirmationHistory: drainConfirmationKey(environmentId),
    readQueueRemovalHistory: queueRemovalKey(environmentId, "workspace-paid-fulfillment"),
    readRetirementHistory: retirementKey(environmentId, imageRepositoryStepId, "intent"),
    readDeploymentPlanHistory: deploymentPlanKey(environmentId),
    readDeploymentRemovalHistory: deploymentRemovalKey(environmentId, "dpl_outgoing42"),
    readApprovalReleaseHistory: approvalReleaseKey(environmentId),
    readPreviewChangeHistory: previewChangeKey(environmentId, incomingHead),
    readDeploymentRequestHistory: deploymentRequestKey(environmentId, incomingHead),
    readDeploymentConfirmationHistory: deploymentConfirmationKey(environmentId, incomingHead),
    readPreviewDispatchHistory: previewDispatchKey(environmentId, incomingHead, digest("e"), digest("7")),
    readPreviewRunStartHistory: previewRunStartKey(environmentId, incomingHead, digest("e"), "424242"),
    readPreviewStatusHistory: previewStatusKey(environmentId, incomingHead, digest("6")),
    readPreviewStatusReceiptHistory: previewStatusReceiptKey(environmentId, incomingHead, digest("6")),
    readPreviewMigrationHistory: previewMigrationKey(environmentId, incomingHead, "intent"),
    readDeploymentBindingHistory: deploymentBindingKey(environmentId, incomingHead, "intent"),
    readRolloutProgressHistory: key,
  };
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));

  test("names every history reader and the rollout progress entry points", () => {
    assert.deepEqual([...histories].sort(), Object.keys(historyKeys).sort());
    assert.ok(writers.includes("createRolloutProgressRecord"));
  });

  test("each history reader accepts its own key and refuses every other kind's key", async () => {
    const w = world();
    for (const reader of histories) {
      for (const [owner, target] of Object.entries(historyKeys)) {
        if (owner === reader) continue;
        await assert.rejects(storage[reader]({ key: target, accessToken, request: w.request }), { reason: "invalid-input" },
          `${reader} ${target}`);
      }
      await assert.rejects(storage[reader]({ key: approvalRecordKey, accessToken, request: w.request }), { reason: "invalid-input" });
      await assert.rejects(storage[reader]({ key: buildRecordKey(environmentId), accessToken, request: w.request }),
        { reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
    for (const [reader, target] of Object.entries(historyKeys)) {
      assert.deepEqual(await storage[reader]({ key: target, accessToken, request: w.request }), { stored: [], softDeleted: [] });
    }
  });

  test("the progress history refuses every key but exactly a progress key, without a request", async () => {
    const w = world();
    for (const target of [
      undefined, 42, `${key}.bak`, `preview-rollouts/v1/${foreign}/${incomingHead}/${step}.json`,
      `preview-rollouts/v1/${environmentId}/${incomingHead}/worker.json`, `preview-rollouts/v1/${environmentId}/${incomingHead}/`,
      "preview-rollouts/v1/",
    ]) {
      await assert.rejects(readRolloutProgressHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readRolloutProgressHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readRolloutProgressHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the progress history reports both histories, soft-deleted generations included", async () => {
    const w = world({ objects: { [key]: {
      live: { generation: "1600000000000003", bytes: entryBytes },
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
      softDeleted: ["1600000000000001"],
    } } });
    assert.deepEqual(await readRolloutProgressHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
  });

  test("the progress writer reaches only canonical progress of the head and step its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => { asked = true; return true; } };
    for (const [target, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      ...rolloutProgressSteps.filter((name) => name !== step)
        .map((name) => [rolloutProgressKey(environmentId, incomingHead, name), entryBytes]),
      [rolloutProgressKey(environmentId, outgoingHead, step), entryBytes],
      [rolloutProgressKey(incomingFor(43).environment_id, incomingHead, step), entryBytes],
      [`preview-rollouts/v1/${foreign}/${incomingHead}/${step}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-rollouts/v0/${environmentId}/${incomingHead}/${step}.json`, entryBytes],
      [`${key}/x`, entryBytes],
      [`preview-rollouts/v1/${environmentId}/${incomingHead.toUpperCase()}/${step}.json`, entryBytes],
      [key, encode(changeFor(desired))],
      [key, encode(receiptFor(desired))],
      [key, encode(entry, 2)],
      [key, new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes])],
      [key, encode(progressFor(incomingFor(43), step))],
      [key, encode(progressFor(desired, "api-access"))],
      [key, encode(progressFor(desired, step, { after_digest: digest("5") }))],
      [key, encode(progressFor(desired, step, { previous_generation: changeGeneration }))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assertRefused(await createRolloutProgressRecord({ ...source, key: target, bytes }), "invalid-input");
    }
    for (const input of [undefined, null, "input"]) assertRefused(await createRolloutProgressRecord(input), "invalid-input");
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    assert.equal((await createRolloutProgressRecord({ ...source, key, bytes: entryBytes })).state, "created");
  });

  test("the progress writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createRolloutProgressRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer refuses a progress key and progress bytes", async () => {
    const w = world();
    for (const name of writers.filter((writer) => writer !== "createRolloutProgressRecord")) {
      for (const [target, bytes] of [
        ...rolloutProgressSteps.map((name) => {
          const progress = progressFor(desired, name);
          return [rolloutProgressKey(environmentId, incomingHead, name), encode(progress)];
        }),
        [key, encode(changeFor(desired))],
        ...otherKeys.map((other) => [other, entryBytes]),
      ]) {
        assertRefused(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          "invalid-input"
        );
      }
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary creation, replacement and the unused check cannot target progress", async () => {
    const w = stored();
    for (const target of [key, rolloutProgressKey(incomingFor(43).environment_id, outgoingHead, "image")]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: target }, "1700000000000001", entryBytes), {
        reason: "invalid-scope",
      });
      assert.equal(await unusedRecordKey({ key: target, accessToken, request: w.request }), false);
    }
    assert.equal(w.calls.length, 0);
  });
});
