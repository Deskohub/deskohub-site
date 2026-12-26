import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewDeliveryStep, previewDeliverySteps, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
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
import { queueRemovalKey } from "./queue-removal-journal.mjs";
import {
  createDrainRecord,
  createInitialRecord,
  createQueueRemovalRecord,
  createRetirementRecord,
  readDrainHistory,
  readQueueRemovalHistory,
  readRetirementHistory,
  replaceStoredRecord,
  unusedRecordKey,
} from "./record-storage-write.mjs";
import {
  readRetirementRecord,
  retirementKey,
  unusedRetirementRecord,
  writeRetirementRecord,
} from "./retirement-journal.mjs";
import { parseRetirementKey } from "./retirement-record.mjs";
import { repositoryId } from "./target.mjs";

const desired = desiredFor();
const recordStepIds = ["record-frontend", "record-services", "record-container"];
const stepIds = [...previewDeliverySteps.map(({ id }) => id), "image-repository", ...recordStepIds];
const phases = ["intent", "completion"];
const stepId = "tasks-worker-service";
const otherStepId = "scheduler-worker-service";
const phase = "intent";
const key = retirementKey(desired.environment_id, stepId, phase);
const createdAt = "2026-12-16T10:11:12.529Z";

/** A canonical record for `target`, `entryStep` and `entryPhase`, fields in canonical order. */
const entryFor = (target = desired, entryStep = stepId, entryPhase = phase, overrides = {}) => ({
  schema: "workspace-preview-retirement/v2",
  repository_id: String(repositoryId),
  pr_number: target.resources.pr_number,
  environment_id: target.environment_id,
  head_sha: target.version.head_sha,
  step_id: entryStep,
  phase: entryPhase,
  drain_generation: "1690000000000001",
  previous_generation: "1690000000000002",
  approval_digest: digest("1"),
  build_generation: "1690000000000003",
  writer_endpoint: digest("2"),
  callback_origin_digest: digest("7"),
  image_digest: `sha256:${digest("3")}`,
  before_digest: digest("4"),
  marker_digest: digest("5"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  closed_at: "2026-12-16T10:11:12Z",
  observed_at: "2026-12-16T10:11:12.345Z",
  ...(entryPhase === "completion" ? { intent_generation: "1690000000000004", after_digest: digest("6") } : {}),
  ...overrides,
});

const entry = entryFor();
const entryBytes = encode(entry);
const completion = entryFor(desired, stepId, "completion");
const completionBytes = encode(completion);
const reasons = new Set([
  "invalid-input",
  "unverified",
  "history-present",
  "unauthorized",
  "write-conflict",
  "write-unconfirmed",
]);

const write = (w, overrides = {}) =>
  writeRetirementRecord({
    desired, accessToken, request: w.request, stepId, phase, entry, authorize: async () => true, ...overrides,
  });

const read = (w, overrides = {}) =>
  readRetirementRecord({ desired, accessToken, request: w.request, stepId, phase, ...overrides });

const unused = (w, overrides = {}) =>
  unusedRetirementRecord({ desired, accessToken, request: w.request, stepId, phase, ...overrides });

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
const text = (bytes) => new TextDecoder().decode(bytes);

describe("retirementKey", () => {
  test("names one phase of one step of one environment outside every other record and stack prefix", () => {
    assert.equal(key, `preview-retirements/v1/${desired.environment_id}/${stepId}/${phase}.json`);
    const keys = stepIds.flatMap((step) => phases.map((name) => retirementKey(desired.environment_id, step, name)));
    assert.equal(new Set(keys).size, stepIds.length * phases.length);
    const others = [
      drainReceiptKey(desired.environment_id),
      buildRecordKey(desired.environment_id),
      approvalRecordKey,
      ...previewQueueTopics.map((topic) => queueRemovalKey(desired.environment_id, topic)),
    ];
    for (const name of keys) {
      assert.deepEqual(parseRetirementKey(name), {
        environmentId: desired.environment_id,
        stepId: name.split("/").at(-2),
        phase: name.split("/").at(-1).slice(0, -".json".length),
      });
      // No key is a listing prefix of another, of any kind.
      assert.equal(keys.filter((other) => other.startsWith(name)).length, 1);
      for (const other of others) {
        assert.ok(!other.startsWith(name) && !name.startsWith(other));
      }
    }
  });

  test("accepts exactly the delivery steps, the image repository and the three record steps", () => {
    assert.equal(stepIds.length, new Set(stepIds).size);
    assert.ok(stepIds.includes("image-repository"));
    for (const step of recordStepIds) assert.equal(previewDeliveryStep(step), undefined);
    for (const step of stepIds) for (const name of phases) retirementKey(desired.environment_id, step, name);
  });

  test("refuses anything but an environment ID, a canonical step and a phase", () => {
    for (const value of [undefined, "", "wp-../x", "workspace-1", `${desired.environment_id}/x`, 42]) {
      assert.throws(() => retirementKey(value, stepId, phase), TypeError);
    }
    for (const value of [
      undefined, "", "tasks-worker", "image", "images", "image-repository/x", `${stepId}/x`, `../${stepId}`,
      stepId.toUpperCase(), ` ${stepId}`, "toString", "__proto__", "constructor", "hasOwnProperty", 0, [stepId],
      { toString: () => stepId }, "workspace-paid-fulfillment", "PreviewEnvironmentTasksWorker",
      "record", "records", "record-", "record-database", "record-frontend/x", "Record-frontend", "record-frontend ",
      "record_services", "records-container", "frontend", "container", "record-frontend,record-services",
      ["record-frontend"], { toString: () => "record-container" },
    ]) {
      assert.throws(() => retirementKey(desired.environment_id, value, phase), TypeError);
    }
    for (const value of [undefined, "", "Intent", "complete", "completed", "intent/x", " intent", "toString", 0, ["intent"]]) {
      assert.throws(() => retirementKey(desired.environment_id, stepId, value), TypeError);
    }
  });

  test("parses only exactly a retirement key", () => {
    for (const name of [
      undefined,
      42,
      `${key}/x`,
      `${key}.bak`,
      `/${key}`,
      key.replace("/v1/", "/v0/"),
      key.replace("/v1/", "//v1/"),
      key.replace(".json", ".JSON"),
      key.replace(`/${stepId}/`, `/${stepId}/x/`),
      key.replace(`/${stepId}/`, "/toString/"),
      key.replace(`/${stepId}/`, "/__proto__/"),
      key.replace(`/${stepId}/`, "/record/"),
      key.replace(`/${stepId}/`, "/record-frontend/x/"),
      key.replace(`/${stepId}/`, "/Record-services/"),
      key.replace(`/${stepId}/`, "/record-database/"),
      key.replace("/intent.json", "/Intent.json"),
      key.replace("/intent.json", "/constructor.json"),
      key.replace(desired.environment_id, "wp-ABCDEF-42"),
      `preview-retirements/v1/${desired.environment_id}/${stepId}.json`,
      `preview-retirements/v1/${desired.environment_id}.json`,
      `preview-retirements/v1/${desired.environment_id}/${stepId}/intent/completion.json`,
      `preview-retirements/v1/${desired.environment_id}/${stepId}/intent/x/completion.json`,
      queueRemovalKey(desired.environment_id, previewQueueTopics[0]),
      drainReceiptKey(desired.environment_id),
    ]) {
      assert.equal(parseRetirementKey(name), undefined);
    }
  });
});

describe("writeRetirementRecord", () => {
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
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
      assert.equal(url.searchParams.get("prefix"), key);
    }
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
  });

  test("stores exactly the canonical intent JSON in canonical field order", async () => {
    const w = world();
    await write(w);
    assert.equal(
      text(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-retirement/v2","repository_id":"${entry.repository_id}","pr_number":"42",` +
        `"environment_id":"${desired.environment_id}","head_sha":"${sha("a")}","step_id":"${stepId}",` +
        `"phase":"intent","drain_generation":"1690000000000001","previous_generation":"1690000000000002",` +
        `"approval_digest":"${digest("1")}","build_generation":"1690000000000003",` +
        `"writer_endpoint":"${digest("2")}","callback_origin_digest":"${digest("7")}",` +
        `"image_digest":"sha256:${digest("3")}",` +
        `"before_digest":"${digest("4")}","marker_digest":"${digest("5")}",` +
        `"workflow_id":"321","run_id":"9001","run_attempt":"1","controller_sha":"${sha("c")}",` +
        `"closed_at":"2026-12-16T10:11:12Z","observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("stores exactly the canonical completion JSON, with its two fields appended", async () => {
    const w = world();
    assert.equal((await write(w, { phase: "completion", entry: completion })).state, "created");
    const stored = text(w.uploads()[0].bytes);
    assert.equal(
      stored,
      text(entryBytes).replace('"phase":"intent"', '"phase":"completion"').slice(0, -1) +
        `,"intent_generation":"1690000000000004","after_digest":"${digest("6")}"}`
    );
    assert.equal(w.uploads()[0].url.searchParams.get("name"), retirementKey(desired.environment_id, stepId, "completion"));
    assert.deepEqual((await read(w, { phase: "completion" })).entry, completion);
  });

  test("records both phases of every step, each at its own key", async () => {
    const w = world();
    for (const step of stepIds) {
      for (const name of phases) {
        assert.deepEqual(await unused(w, { stepId: step, phase: name }), true);
        const result = await write(w, { stepId: step, phase: name, entry: entryFor(desired, step, name) });
        assert.equal(result.state, "created", `${step} ${name}`);
        assert.equal(await unused(w, { stepId: step, phase: name }), false);
      }
    }
    assert.deepEqual(
      w.uploads().map(({ url }) => url.searchParams.get("name")),
      stepIds.flatMap((step) => phases.map((name) => retirementKey(desired.environment_id, step, name)))
    );
    for (const step of stepIds) {
      for (const name of phases) {
        assert.deepEqual((await read(w, { stepId: step, phase: name })).entry, entryFor(desired, step, name));
      }
    }
  });

  test("accepts an observation at the closure's own instant", async () => {
    const w = world();
    const atClosure = entryFor(desired, stepId, phase, { observed_at: "2026-12-16T10:11:12.000Z" });
    assert.equal((await write(w, { entry: atClosure })).state, "created");
    assert.deepEqual((await read(w)).entry, atClosure);
  });

  const generationFields = ["drain_generation", "previous_generation", "build_generation"];
  const hexFields = ["approval_digest", "writer_endpoint", "callback_origin_digest", "before_digest", "marker_digest"];
  const badDecimals = (field) => [
    { [field]: "0" },
    { [field]: "01" },
    { [field]: "-1" },
    { [field]: "+1" },
    { [field]: "1e3" },
    { [field]: " 1" },
    { [field]: "1".repeat(21) },
    { [field]: 1690000000000001 },
  ];
  const badHex = (field) => [
    { [field]: digest("A") },
    { [field]: digest("1").slice(1) },
    { [field]: `${digest("1")}0` },
    { [field]: `sha256:${digest("1")}` },
    { [field]: digest("g") },
    { [field]: "" },
  ];
  const sharedOverrides = [
    { schema: "workspace-preview-retirement/v1" },
    { schema: "workspace-preview-retirement/v3" },
    { schema: "workspace-preview-queue-removal/v1" },
    { schema: "workspace-preview-drain/v1" },
    { repository_id: "1" },
    { repository_id: Number(repositoryId) },
    { pr_number: "43" },
    { pr_number: 42 },
    { pr_number: "042" },
    { environment_id: desiredFor(43).environment_id },
    { head_sha: sha("b") },
    { head_sha: sha("A") },
    { head_sha: "a".repeat(39) },
    { step_id: otherStepId },
    { step_id: "image-repository" },
    { step_id: "toString" },
    { step_id: undefined },
    { phase: "Intent" },
    { phase: "Completion" },
    { phase: undefined },
    ...generationFields.flatMap(badDecimals),
    ...hexFields.flatMap(badHex),
    { callback_origin_digest: "https://pr-42.preview.example.test" },
    { callback_origin_digest: "https://pr-42.preview.example.test/" },
    { callback_origin_digest: undefined },
    { callback_origin_digest: null },
    { callback_origin_digest: Number.parseInt(digest("7").slice(0, 8), 16) },
    { callback_origin_digest: ` ${digest("7")}` },
    { image_digest: digest("3") },
    { image_digest: `sha256:${digest("A")}` },
    { image_digest: `sha256:${digest("3").slice(1)}` },
    { image_digest: `SHA256:${digest("3")}` },
    { image_digest: `sha512:${digest("3")}` },
    { workflow_id: "0" },
    { workflow_id: "abc" },
    { run_id: "" },
    { run_id: "1.5" },
    { run_attempt: "2" },
    { run_attempt: "01" },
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
  ];

  for (const entryPhase of phases) {
    test(`refuses a non-canonical, unbound or malformed ${entryPhase} without a request or authorization`, async () => {
      const base = entryFor(desired, stepId, entryPhase);
      const reordered = Object.fromEntries(Object.entries(base).reverse());
      const { observed_at: _observedAt, ...missing } = base;
      const inherited = Object.create(base);
      const withGetter = { ...base };
      Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
      const withSymbol = { ...base, [Symbol("extra")]: "x" };
      const hidden = { ...base };
      Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
      const nonEnumerable = { ...base };
      Object.defineProperty(nonEnumerable, "observed_at", { enumerable: false, value: base.observed_at });
      const nullPrototype = Object.assign(Object.create(null), base);
      const phaseOnly =
        entryPhase === "completion"
          ? [
              ...badDecimals("intent_generation"),
              ...badHex("after_digest"),
              { after_digest: base.before_digest },
              { phase: "intent" },
            ]
          : [{ intent_generation: "1690000000000004" }, { after_digest: digest("6") }, { phase: "completion" }];
      const { intent_generation: _intent, ...withoutIntent } = entryFor(desired, stepId, "completion");
      const { after_digest: _after, ...withoutAfter } = entryFor(desired, stepId, "completion");
      const swapped = (() => {
        const { intent_generation: intentGeneration, after_digest: afterDigest, ...rest } =
          entryFor(desired, stepId, "completion");
        return { ...rest, after_digest: afterDigest, intent_generation: intentGeneration };
      })();
      const interleaved = (() => {
        const { observed_at: observedAt, ...rest } = entryFor(desired, stepId, "completion");
        return { ...rest, observed_at: observedAt };
      })();
      const cases = [
        ...[...sharedOverrides, ...phaseOnly].map((overrides) => ({ entry: entryFor(desired, stepId, entryPhase, overrides) })),
        { entry: entryFor(desiredFor(43), stepId, entryPhase) },
        { entry: entryFor(desired, otherStepId, entryPhase) },
        { entry: entryFor(desired, stepId, entryPhase === "intent" ? "completion" : "intent") },
        { entry: receiptFor(desired) },
        { entry: reordered },
        { entry: missing },
        { entry: inherited },
        { entry: nullPrototype },
        { entry: withGetter },
        { entry: withSymbol },
        { entry: hidden },
        { entry: nonEnumerable },
        { entry: JSON.stringify(base) },
        { entry: encode(base) },
        { entry: [base] },
        { entry: null },
        ...(entryPhase === "completion" ? [withoutIntent, withoutAfter, swapped, interleaved].map((value) => ({ entry: value })) : []),
      ].map((overrides) => ({ phase: entryPhase, ...overrides }));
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
    });
  }

  test("refuses an unknown step, phase, desired environment or source without a request", async () => {
    const changedDesired = structuredClone(desired);
    changedDesired.resources.state.bucket = "other-bucket";
    for (const overrides of [
      { stepId: otherStepId },
      { stepId: "image" },
      { stepId: "toString" },
      { stepId: "__proto__" },
      { stepId: undefined },
      { stepId: [stepId] },
      { stepId: { toString: () => stepId } },
      { phase: "completion" },
      { phase: "Intent" },
      { phase: undefined },
      { phase: ["intent"] },
      { desired: desiredFor(43) },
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
    ]) {
      const w = world();
      assertRefused(await write(w, { authorize: assert.fail, ...overrides }), "invalid-input");
      assert.equal(w.calls.length, 0);
    }
    for (const input of [undefined, null, "input", [entry]]) {
      assertRefused(await writeRetirementRecord(input), "invalid-input");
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
    const base = { desired, stepId, phase, accessToken, request: w.request, authorize: assert.fail };
    for (const input of [
      { ...base, entry: throwing },
      { ...base, entry: proxy },
      { ...base, entry, get stepId() { throw new Error("detail"); } },
      { ...base, entry, get phase() { throw new Error("detail"); } },
      { phase, stepId, accessToken, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
      new Proxy({ ...base, entry }, { get: () => { throw new Error("detail"); } }),
    ]) {
      assert.deepEqual(await writeRetirementRecord(input), { state: "refused", reason: "invalid-input" });
    }
    assert.equal(w.calls.length, 0);
  });

  test("copies desired, step, phase and entry before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const mutableEntry = { ...entry };
    const input = { desired: mutableDesired, stepId, phase, accessToken, request: w.request, entry: mutableEntry,
      authorize: async () => true };
    const pending = writeRetirementRecord(input);
    mutableEntry.before_digest = digest("f");
    mutableEntry.callback_origin_digest = digest("f");
    mutableDesired.resources.pr_number = "43";
    input.stepId = otherStepId;
    input.phase = "completion";
    input.entry = completion;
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

  test("refuses a v2 record over a stored v1 record, which is neither readable nor unused", async () => {
    const { callback_origin_digest: _origin, ...legacy } = { ...entry, schema: "workspace-preview-retirement/v1" };
    const w = stored(encode(legacy));
    assert.equal(await read(w), undefined);
    assert.equal(await unused(w), false);
    assertRefused(await write(w), "history-present");
    assert.equal(w.uploads().length, 0);
  });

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

  for (const [name, authorize] of [
    ["false", async () => false],
    ["a truthy non-true value", async () => "true"],
    ["one", async () => 1],
    ["a boxed true", async () => Object(true)],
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

  test("asks authority exactly once, after the history and bucket checks", async () => {
    const w = world();
    let asked = 0;
    assert.equal((await write(w, { authorize: () => ++asked === 1 })).state, "created");
    assert.equal(asked, 1);
  });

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
    "another key": () =>
      json(200, { bucket, name: retirementKey(desired.environment_id, stepId, "completion"), generation: "1700000000000009" }),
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

  test("a lost reply leaves a record that cleanup can still read, pinned to its one generation", async () => {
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
      metadata: (_call, state) =>
        json(200, { bucket, name: key, generation: state.live.generation, timeCreated: "2026-12-16T10:11:12.344Z" }),
    },
    "readback metadata without a creation time": {
      metadata: (_call, state) => json(200, { bucket, name: key, generation: state.live.generation }),
    },
    "readback content of another generation": {
      media: (_call, state) =>
        new Response(state.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "readback content differing from the upload": {
      media: (_call, state) =>
        new Response(encode(entry, 1), { status: 200, headers: { "x-goog-generation": state.live.generation } }),
    },
    "readback content with a stored encoding": {
      media: (_call, state) =>
        new Response(state.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": state.live.generation, "x-goog-stored-content-encoding": "gzip" },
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
      media: (_call, state, { write: store }) => {
        const reply = new Response(state.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": state.live.generation },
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

  for (const entryPhase of phases) {
    test(`lets exactly one of two concurrent writers create the ${entryPhase}`, async () => {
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
      const first = entryFor(desired, stepId, entryPhase);
      const rival = entryFor(desired, stepId, entryPhase, { marker_digest: digest("9") });
      const results = await Promise.all([
        write(w, { authorize, phase: entryPhase, entry: first }),
        write(w, { authorize, phase: entryPhase, entry: rival }),
      ]);
      assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
      assert.deepEqual(results.find(({ state }) => state === "refused"), { state: "refused", reason: "write-conflict" });
      assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
      assert.deepEqual((await read(w, { phase: entryPhase })).entry, results[0].state === "created" ? first : rival);
    });
  }

  test("concurrent writers of sibling steps and phases each create their own record", async () => {
    const w = world();
    const targets = [
      [stepId, "intent"],
      [stepId, "completion"],
      [otherStepId, "intent"],
      ["image-repository", "intent"],
    ];
    const results = await Promise.all(
      targets.map(([step, name]) => write(w, { stepId: step, phase: name, entry: entryFor(desired, step, name) }))
    );
    assert.ok(results.every(({ state }) => state === "created"));
    for (const [step, name] of targets) {
      assert.deepEqual((await read(w, { stepId: step, phase: name })).entry, entryFor(desired, step, name));
    }
  });

  test("keeps each step and phase of a PR, and two PRs at the same head, apart", async () => {
    const w = world();
    const other = desiredFor(43);
    assert.equal(other.version.head_sha, desired.version.head_sha);
    assert.equal((await write(w)).state, "created");
    assert.equal(await read(w, { phase: "completion" }), undefined);
    assert.equal(await unused(w, { phase: "completion" }), true);
    assert.equal(await read(w, { stepId: otherStepId }), undefined);
    assert.equal(await unused(w, { stepId: otherStepId }), true);
    assert.equal(await read(w, { desired: other }), undefined);
    assert.equal(await unused(w, { desired: other }), true);
    assertRefused(await write(w, { desired: other }), "invalid-input");
    assertRefused(await write(w, { stepId: otherStepId }), "invalid-input");
    assertRefused(await write(w, { phase: "completion" }), "invalid-input");
    assert.equal((await write(w, { phase: "completion", entry: completion })).state, "created");
    assert.equal((await write(w, { stepId: otherStepId, entry: entryFor(desired, otherStepId) })).state, "created");
    assert.equal((await write(w, { desired: other, entry: entryFor(other) })).state, "created");
    assert.deepEqual(
      w.uploads().map(({ url }) => url.searchParams.get("name")),
      [
        key,
        retirementKey(desired.environment_id, stepId, "completion"),
        retirementKey(desired.environment_id, otherStepId, "intent"),
        retirementKey(other.environment_id, stepId, "intent"),
      ]
    );
    assert.deepEqual((await read(w)).entry, entry);
    assert.deepEqual((await read(w, { phase: "completion" })).entry, completion);
    assert.deepEqual((await read(w, { stepId: otherStepId })).entry, entryFor(desired, otherStepId));
    assert.deepEqual((await read(w, { desired: other })).entry, entryFor(other));
  });

  test("other write-once records neither block nor stand in for a retirement record", async () => {
    const topic = previewQueueTopics[0];
    const w = world();
    w.write(drainReceiptKey(desired.environment_id), encode(receiptFor(desired)));
    w.write(queueRemovalKey(desired.environment_id, topic), entryBytes);
    w.write(buildRecordKey(desired.environment_id), entryBytes);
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

describe("readRetirementRecord", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(Object.keys(found), ["generation", "createdAt", "entry"]);
    assert.deepEqual(Object.keys(found.entry), Object.keys(entry));
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    const media = w.calls.find(({ url }) => url.searchParams.get("alt") === "media");
    assert.equal(media.url.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("reads a completion with its two appended fields", async () => {
    const completionKey = retirementKey(desired.environment_id, stepId, "completion");
    const found = await read(stored(completionBytes, completionKey), { phase: "completion" });
    assert.deepEqual(found.entry, completion);
    assert.deepEqual(Object.keys(found.entry).slice(-2), ["intent_generation", "after_digest"]);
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

  const tamper = (bytes, from, to) => {
    const source = text(bytes);
    assert.ok(source.includes(from));
    return new TextEncoder().encode(source.replace(from, to));
  };
  for (const [name, bytes] of Object.entries({
    "indented JSON": encode(entry, 1),
    "reordered fields": encode(Object.fromEntries(Object.entries(entry).reverse())),
    "an extra field": encode({ ...entry, extra: "x" }),
    "a missing field": encode({ ...entry, observed_at: undefined }),
    "a duplicated field": tamper(entryBytes, '"run_id":"9001"', '"run_id":"1","run_id":"9001"'),
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes]),
    "a trailing newline": new Uint8Array([...entryBytes, 0x0a]),
    "a leading space": new Uint8Array([0x20, ...entryBytes]),
    "escaped but equal text": tamper(entryBytes, '"run_id"', '"run\\u005fid"'),
    "an escaped value": tamper(entryBytes, '"phase":"intent"', '"phase":"\\u0069ntent"'),
    "invalid UTF-8": new Uint8Array([0x7b, 0xff, 0x7d]),
    "not JSON": new TextEncoder().encode("not json"),
    "a list": encode([entry]),
    "an empty body": new Uint8Array(0),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(entryFor(desired, stepId, phase, { head_sha: sha("b") })),
    "another PR": encode(entryFor(desiredFor(43))),
    "another step": encode(entryFor(desired, otherStepId)),
    "the completion": completionBytes,
    "an intent claiming completion fields": encode({ ...entry, intent_generation: "1", after_digest: digest("6") }),
    "another schema": encode(entryFor(desired, stepId, phase, { schema: "workspace-preview-retirement/v3" })),
    "a v1 record without a callback origin digest": encode(
      (({ callback_origin_digest: _origin, ...legacy }) => ({ ...legacy, schema: "workspace-preview-retirement/v1" }))(entry)
    ),
    "a v2 record without a callback origin digest": encode({ ...entry, callback_origin_digest: undefined }),
    "a v1 record with a callback origin digest": encode({ ...entry, schema: "workspace-preview-retirement/v1" }),
    "a raw callback origin": encode(
      entryFor(desired, stepId, phase, { callback_origin_digest: "https://pr-42.preview.example.test" })
    ),
    "an uppercase callback origin digest": encode(entryFor(desired, stepId, phase, { callback_origin_digest: digest("A") })),
    "a prefixed callback origin digest": encode(
      entryFor(desired, stepId, phase, { callback_origin_digest: `sha256:${digest("7")}` })
    ),
    "a callback origin digest before the writer endpoint": tamper(
      entryBytes,
      `"writer_endpoint":"${digest("2")}","callback_origin_digest":"${digest("7")}"`,
      `"callback_origin_digest":"${digest("7")}","writer_endpoint":"${digest("2")}"`
    ),
    "a callback origin digest after the image digest": tamper(
      entryBytes,
      `"callback_origin_digest":"${digest("7")}","image_digest":"sha256:${digest("3")}"`,
      `"image_digest":"sha256:${digest("3")}","callback_origin_digest":"${digest("7")}"`
    ),
    "a drain receipt": encode(receiptFor(desired)),
    "a second run attempt": encode(entryFor(desired, stepId, phase, { run_attempt: "2" })),
    "an uppercase digest": encode(entryFor(desired, stepId, phase, { marker_digest: digest("A") })),
    "a bare image digest": encode(entryFor(desired, stepId, phase, { image_digest: digest("3") })),
    "a zero generation": encode(entryFor(desired, stepId, phase, { build_generation: "0" })),
    "an observation before closure": encode(entryFor(desired, stepId, phase, { observed_at: "2026-12-16T10:11:11.000Z" })),
    "a fractional closure": encode(entryFor(desired, stepId, phase, { closed_at: "2026-12-16T10:11:12.000Z" })),
    "a truncated digest": tamper(entryBytes, `"marker_digest":"${digest("5")}"`, `"marker_digest":"${digest("5").slice(1)}"`),
    "a tampered phase": tamper(entryBytes, '"phase":"intent"', '"phase":"completion"'),
    "a tampered step": tamper(entryBytes, `"step_id":"${stepId}"`, `"step_id":"${otherStepId}"`),
  })) {
    test(`is undefined for ${name}`, async () => {
      assert.equal(await read(stored(bytes)), undefined);
    });
  }

  for (const [name, bytes] of Object.entries({
    "an intent": entryBytes,
    "equal before and after digests": encode(
      entryFor(desired, stepId, "completion", { after_digest: digest("4") })
    ),
    "a zero intent generation": encode(entryFor(desired, stepId, "completion", { intent_generation: "0" })),
    "swapped appended fields": tamper(
      completionBytes,
      `"intent_generation":"1690000000000004","after_digest":"${digest("6")}"`,
      `"after_digest":"${digest("6")}","intent_generation":"1690000000000004"`
    ),
    "a missing appended field": encode({ ...completion, after_digest: undefined }),
    "no callback origin digest": encode({ ...completion, callback_origin_digest: undefined }),
    "a raw callback origin": encode(
      entryFor(desired, stepId, "completion", { callback_origin_digest: "https://pr-42.preview.example.test" })
    ),
    "the v1 schema": encode({ ...completion, schema: "workspace-preview-retirement/v1" }),
  })) {
    test(`is undefined for a completion holding ${name}`, async () => {
      const completionKey = retirementKey(desired.environment_id, stepId, "completion");
      assert.equal(await read(stored(bytes, completionKey), { phase: "completion" }), undefined);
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
      media: (_call, state) =>
        new Response(state.live.bytes, { status: 200, headers: { "x-goog-generation": "1700000000000002" } }),
    },
    "a replacement between metadata and content": {
      metadata: (_call, _state, { write: store }) => {
        const reply = json(200, { bucket, name: key, generation: "1700000000000001", timeCreated: createdAt });
        store(key, entryBytes);
        return reply;
      },
    },
    "a replacement between content and listing": {
      media: (_call, state, { write: store }) => {
        const reply = new Response(state.live.bytes, {
          status: 200,
          headers: { "x-goog-generation": state.live.generation },
        });
        store(key, entryBytes);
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
      { stepId: undefined },
      { stepId: "toString" },
      { stepId: "image" },
      { stepId: `${stepId}/intent` },
      { phase: undefined },
      { phase: "Intent" },
      { phase: "intent.json" },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await read(w, overrides), undefined);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await readRetirementRecord(input), undefined);
    assert.equal(
      await readRetirementRecord({ stepId, phase, accessToken, request: w.request, get desired() { throw new Error("detail"); } }),
      undefined
    );
    assert.equal(w.calls.length, 0);
  });

  test("is undefined for a record of an older head of the same PR", async () => {
    const w = stored();
    assert.equal(await read(w, { desired: desiredFor(42, sha("b")) }), undefined);
    assert.equal(w.uploads().length, 0);
  });

  test("ignores records under an older or foreign layout", async () => {
    const w = world();
    for (const name of [
      `preview-retirements/v0/${desired.environment_id}/${stepId}/${phase}.json`,
      `preview-retirements/${desired.environment_id}/${stepId}/${phase}.json`,
      `preview-retirements/v1/${desired.environment_id}/${stepId}.json`,
      `preview-retirements/v1/${desired.environment_id}/${phase}/${stepId}.json`,
      `preview-retirements/v1/${desired.environment_id}.json`,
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

describe("unusedRetirementRecord", () => {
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
    "malformed bytes": { [key]: { live: { generation: "1600000000000001", bytes: new Uint8Array([0x7b]) } } },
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

  test("checks the bucket before any history", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    assert.equal(await unused(w), false);
    assert.deepEqual(shapes(w), ["bucket"]);
  });

  test("is false for bad input, without a request", async () => {
    const w = world();
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { stepId: undefined },
      { stepId: "constructor" },
      { phase: undefined },
      { phase: "completed" },
      { accessToken: 42 },
      { request: "fetch" },
    ]) {
      assert.equal(await unused(w, overrides), false);
    }
    for (const input of [undefined, null, "input"]) assert.equal(await unusedRetirementRecord(input), false);
    assert.equal(
      await unusedRetirementRecord({ desired, phase, accessToken, request: w.request, get stepId() { throw new Error("detail"); } }),
      false
    );
    assert.equal(w.calls.length, 0);
  });
});

describe("storage keeps retirement records apart from every other record", () => {
  const drainKey = drainReceiptKey(desired.environment_id);
  const drainBytes = encode(receiptFor(desired));
  const topic = previewQueueTopics[0];
  const queueKey = queueRemovalKey(desired.environment_id, topic);
  const foreign = "wp-000000-42";
  const completionKey = retirementKey(desired.environment_id, stepId, "completion");

  test("the retirement writer reaches only canonical records at their own key, even on a direct call", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => { asked = true; return true; } };
    for (const [target, bytes] of [
      [drainKey, drainBytes],
      [drainKey, entryBytes],
      [queueKey, entryBytes],
      [buildRecordKey(desired.environment_id), entryBytes],
      [approvalRecordKey, entryBytes],
      [completionKey, entryBytes],
      [retirementKey(desired.environment_id, otherStepId, phase), entryBytes],
      [retirementKey(desiredFor(43).environment_id, stepId, phase), entryBytes],
      [`preview-retirements/v1/${foreign}/${stepId}/${phase}.json`, encode({ ...entry, environment_id: foreign })],
      [`preview-retirements/v0/${desired.environment_id}/${stepId}/${phase}.json`, entryBytes],
      [`${key}/x`, entryBytes],
      [`${key}.bak`, entryBytes],
      [`preview-retirements/v1/${desired.environment_id}/x/${stepId}/${phase}.json`, entryBytes],
      [`preview-retirements/v1/${desired.environment_id}/toString/${phase}.json`, encode(entryFor(desired, stepId, phase, { step_id: "toString" }))],
      [key, drainBytes],
      [key, completionBytes],
      [key, encode(entry, 2)],
      [key, new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes])],
      [key, encode(entryFor(desired, otherStepId))],
      [key, encode(entryFor(desired, stepId, phase, { image_digest: digest("3") }))],
      [completionKey, encode(entryFor(desired, stepId, "completion", { after_digest: digest("4") }))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [key, text(entryBytes)],
      [undefined, entryBytes],
    ]) {
      assertRefused(await createRetirementRecord({ ...source, key: target, bytes }), "invalid-input");
    }
    for (const input of [undefined, null, "input"]) assertRefused(await createRetirementRecord(input), "invalid-input");
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // Any head of the PR may be stored; the domain module pins the approved one.
    const olderHead = encode(entryFor(desired, stepId, phase, { head_sha: sha("b") }));
    assert.equal((await createRetirementRecord({ ...source, key, bytes: olderHead })).state, "created");
    assert.equal((await createRetirementRecord({ ...source, key: completionKey, bytes: completionBytes })).state, "created");
  });

  test("the retirement writer copies bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createRetirementRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("the retirement writer never replays or replaces a stored record", async () => {
    const w = stored();
    assertRefused(
      await createRetirementRecord({ key, accessToken, request: w.request, authorize: assert.fail, bytes: entryBytes }),
      "history-present"
    );
    assert.equal(w.uploads().length, 0);
  });

  test("other write-once writers and histories never reach a retirement key", async () => {
    const w = world();
    for (const target of [key, completionKey, retirementKey(desired.environment_id, "image-repository", "intent")]) {
      for (const bytes of [entryBytes, completionBytes, drainBytes]) {
        assertRefused(
          await createDrainRecord({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          "invalid-input"
        );
        assertRefused(
          await createQueueRemovalRecord({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          "invalid-input"
        );
      }
      await assert.rejects(readDrainHistory({ key: target, accessToken, request: w.request }), { reason: "invalid-input" });
      await assert.rejects(readQueueRemovalHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    // Nor can they store retirement bytes at their own keys.
    for (const bytes of [entryBytes, completionBytes]) {
      assertRefused(
        await createDrainRecord({ key: drainKey, accessToken, request: w.request, authorize: assert.fail, bytes }),
        "invalid-input"
      );
      assertRefused(
        await createQueueRemovalRecord({ key: queueKey, accessToken, request: w.request, authorize: assert.fail, bytes }),
        "invalid-input"
      );
    }
    for (const target of [undefined, drainKey, queueKey, approvalRecordKey, buildRecordKey(desired.environment_id), `${key}.bak`]) {
      await assert.rejects(readRetirementHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readRetirementHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readRetirementHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("ordinary creation and replacement cannot target a retirement record or store its bytes", async () => {
    const w = stored();
    for (const target of [key, completionKey, retirementKey(desiredFor(43).environment_id, "image-repository", "completion")]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key: target }, "1700000000000001", entryBytes), {
        reason: "invalid-scope",
      });
      assertRefused(
        await createInitialRecord({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes: entryBytes }),
        "invalid-input"
      );
      assert.equal(await unusedRecordKey({ key: target, accessToken, request: w.request }), false);
    }
    for (const target of [approvalRecordKey, buildRecordKey(desired.environment_id)]) {
      for (const bytes of [entryBytes, completionBytes]) {
        assertRefused(
          await createInitialRecord({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          "invalid-input"
        );
      }
    }
    assert.equal(w.calls.length, 0);
  });
});
