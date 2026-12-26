import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import { deploymentConfirmationKey } from "./deployment-confirmation-record.mjs";
import { confirmationFor } from "./deployment-confirmation-journal.test-utils.mjs";
import { deploymentRequestKey } from "./deployment-request-record.mjs";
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
import { previewChangeKey } from "./preview-change-record.mjs";
import { changeFor } from "./preview-change-journal.test-utils.mjs";
import { previewDispatchKey } from "./preview-dispatch-record.mjs";
import { migrationConfirmedFor, migrationIntentFor } from "./preview-migration-journal.test-utils.mjs";
import { readPreviewMigration, writePreviewMigration } from "./preview-migration-journal.mjs";
import { previewMigrationKey } from "./preview-migration-record.mjs";
import {
  deploymentBindingKey,
  deploymentBindingSchema,
  readDeploymentBinding,
  unusedDeploymentBinding,
  writeDeploymentBinding,
} from "./deployment-binding-journal.mjs";
import {
  boundFor,
  boundHead,
  bindingConfirmedFor,
  bindingFor,
  bindingIntentFor,
} from "./deployment-binding-journal.test-utils.mjs";
import { parseDeploymentBindingKey } from "./deployment-binding-record.mjs";
import { previewRunStartKey } from "./preview-run-start-record.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-record.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const { createDeploymentBindingRecord, readDeploymentBindingHistory, replaceStoredRecord, unusedRecordKey } = storage;

const phases = ["intent", "confirmed"];
const desired = boundFor();
const environmentId = desired.environment_id;
const otherHead = sha("a");
const createdAt = "2026-12-16T10:11:12.529Z";
const keyOf = (phase) => deploymentBindingKey(environmentId, boundHead, phase);
const otherPhase = (phase) => (phase === "intent" ? "confirmed" : "intent");
const refused = (reason) => ({ state: "refused", reason });
const withoutOriginDigest = ({ callback_origin_digest: _origin, ...entry }) => entry;
/** A record of the retired v1 schema: no callback origin digest. */
const v1Binding = (phase) =>
  withoutOriginDigest(bindingFor(desired, phase, { schema: "workspace-preview-runtime-binding/v1" }));

const write = (w, phase, overrides = {}) =>
  writeDeploymentBinding({
    desired, phase, accessToken, request: w.request, entry: bindingFor(desired, phase), authorize: async () => true,
    ...overrides,
  });
const read = (w, phase, overrides = {}) =>
  readDeploymentBinding({ desired, phase, accessToken, request: w.request, ...overrides });
const unused = (w, phase, overrides = {}) =>
  unusedDeploymentBinding({ desired, phase, accessToken, request: w.request, ...overrides });

/** A bucket already holding `bytes` as the sole original generation of `objectKey`. */
const stored = (objectKey, bytes) => {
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
// the bound head where the kind names one.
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
  previewChangeKey(environmentId, boundHead),
  rolloutProgressKey(environmentId, boundHead, "image"),
  deploymentRequestKey(environmentId, boundHead),
  deploymentConfirmationKey(environmentId, boundHead),
  previewDispatchKey(environmentId, boundHead, digest("e"), digest("7")),
  previewRunStartKey(environmentId, boundHead, digest("e"), "424242"),
  previewMigrationKey(environmentId, boundHead, "intent"),
  previewMigrationKey(environmentId, boundHead, "confirmed"),
];

// Other kinds' canonical records at the bound head.
const otherEntries = () => [
  requestFor(desired),
  confirmationFor(desired),
  changeFor(desired),
  receiptFor(desired),
  progressFor(desired, "image"),
  migrationIntentFor(desired),
  migrationConfirmedFor(desired),
];

describe("deploymentBindingKey", () => {
  test("names one phase of one head of one environment outside every other record and stack prefix", () => {
    assert.equal(deploymentBindingSchema, "workspace-preview-runtime-binding/v2");
    assert.equal(keyOf("intent"), `preview-runtime-bindings/v1/${environmentId}/${boundHead}/intent.json`);
    assert.equal(keyOf("confirmed"), `preview-runtime-bindings/v1/${environmentId}/${boundHead}/confirmed.json`);
    const keys = [
      ...phases.map(keyOf),
      ...phases.map((phase) => deploymentBindingKey(environmentId, otherHead, phase)),
      ...phases.map((phase) => deploymentBindingKey(boundFor(43).environment_id, boundHead, phase)),
    ];
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    for (const phase of phases) {
      assert.deepEqual(parseDeploymentBindingKey(keyOf(phase)), { environmentId, headSha: boundHead, phase });
    }
  });

  test("throws a TypeError for anything but an environment ID, a full lowercase head and exactly a phase", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => deploymentBindingKey(value, boundHead, "intent"), TypeError);
    }
    for (const value of [undefined, "", sha("B"), boundHead.slice(1), `${boundHead}0`, Object(boundHead),
      { toString: () => boundHead }]) {
      assert.throws(() => deploymentBindingKey(environmentId, value, "intent"), TypeError);
    }
    for (const value of [undefined, "", "Intent", "intent ", "confirm", "confirmation", "intent/confirmed",
      "../intent", Object("intent"), { toString: () => "confirmed" }, ["intent"], 0]) {
      assert.throws(() => deploymentBindingKey(environmentId, boundHead, value), TypeError, String(value));
    }
  });

  test("parses only exactly a deployment binding key", () => {
    for (const name of [
      undefined,
      42,
      `preview-runtime-bindings/v0/${environmentId}/${boundHead}/intent.json`,
      `preview-runtime-bindings/v1/${environmentId}/${sha("B")}/intent.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/Intent.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/confirmation.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/intent.json/x`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/intent/confirmed.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/intent`,
      `/preview-runtime-bindings/v1/${environmentId}/${boundHead}/intent.json`,
      ...otherKeys,
    ]) {
      assert.equal(parseDeploymentBindingKey(name), undefined, String(name));
    }
  });
});

for (const phase of phases) {
  const key = keyOf(phase);
  const siblingKey = keyOf(otherPhase(phase));
  const entry = bindingFor(desired, phase);
  const entryBytes = encode(entry);
  const siblingBytes = encode(bindingFor(desired, otherPhase(phase)));

  describe(`writeDeploymentBinding (${phase})`, () => {
    test("creates the record once, authorizes just before the upload and reads it back pinned", async () => {
      const w = world();
      const asked = [];
      const result = await write(w, phase, { authorize: async () => (asked.push(shapes(w)), true) });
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
      for (const { url } of w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase)) {
        assert.equal(url.searchParams.get("prefix"), key);
      }
      assert.deepEqual(await read(w, phase), { generation: "1700000000000001", createdAt, entry });
      assert.equal(await unused(w, phase), false);
      // The other phase of the same head stays unused and unread.
      assert.equal(await read(w, otherPhase(phase)), undefined);
      assert.equal(await unused(w, otherPhase(phase)), true);
    });

    test("refuses an observation a millisecond after the bucket created it, without a replay", async () => {
      const w = world();
      const late = bindingFor(desired, phase, { observed_at: "2026-12-16T10:11:12.530Z" });
      assert.deepEqual(await write(w, phase, { entry: late }), refused("write-unconfirmed"));
      assert.equal(w.uploads().length, 1);
      assert.equal(await read(w, phase), undefined);
      assert.deepEqual(await write(w, phase, { authorize: assert.fail }), refused("history-present"));
    });

    test("accepts an observation at the bucket's creation time", async () => {
      const w = world();
      const edge = bindingFor(desired, phase, { observed_at: createdAt });
      assert.equal((await write(w, phase, { entry: edge })).state, "created");
      assert.deepEqual((await read(w, phase)).entry, edge);
    });

    test("derives the key from desired and phase alone and ignores any supplied key, target, ref or URL", async () => {
      const w = world();
      const result = await write(w, phase, {
        key: siblingKey, bucket: "other-bucket", step: "image",
        environmentId: boundFor(43).environment_id, headSha: otherHead, prNumber: "43",
        ref: "refs/heads/main", url: "https://storage.googleapis.com/x", target: { limit: 1 },
      });
      assert.equal(result.state, "created");
      assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
    });

    test("refuses malformed, unbound or drifting input without a request or authorization", async () => {
      const reordered = Object.fromEntries(Object.entries(entry).reverse());
      const { observed_at: _observedAt, ...missing } = entry;
      const { vercel_deployment_id: _deployment, ...withoutApproval } = entry;
      const changedDesired = structuredClone(desired);
      changedDesired.resources.state.bucket = "other-bucket";
      const hidden = { ...entry };
      Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
      const dependabot = boundFor(42, boundHead, "dependabot/npm_and_yarn/x-1.2.3");
      const generations = ["approval_generation", "build_generation", "secret_generation"];
      const digests = ["writer_endpoint", "callback_origin_digest", "binding_digest"];
      const ids = ["workflow_id", "run_id"];
      const fieldCases = [
        { schema: "workspace-preview-runtime-binding/v1" },
        { schema: "workspace-preview-runtime-binding/v3" },
        { schema: "workspace-preview-change/v1" },
        { callback_origin_digest: "https://workspace-pr42-abcdef.vercel.app" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: "042" },
        { environment_id: boundFor(43).environment_id },
        { head_sha: otherHead },
        { head_sha: sha("B") },
        { head_sha: boundHead.slice(0, 7) },
        { head_ref: "feat/other" },
        { head_ref: "refs/heads/feat/pr-42" },
        { head_ref: "main" },
        { head_ref: "" },
        { vercel_deployment_id: "dpl_" },
        { vercel_deployment_id: "bound42" },
        { vercel_deployment_id: "https://example.invalid/dpl_bound42" },
        { neon_project_id: "Stub-Project" },
        { neon_project_id: "" },
        { neon_branch_id: "stub-42" },
        { neon_branch_id: "br-STUB" },
        { image_digest: digest("1") },
        { image_digest: `sha256:${digest("A")}` },
        { image_digest: `sha512:${digest("1")}` },
        { image_digest: `sha256:${digest("1")}0` },
        { image_digest: `registry.invalid/x@sha256:${digest("1")}` },
        ...generations.flatMap((field) => [
          { [field]: "0" }, { [field]: "01" }, { [field]: "-1" }, { [field]: "1.5" }, { [field]: " 1" },
          { [field]: "1".repeat(21) }, { [field]: "" }, { [field]: 1680000000000001 },
        ]),
        ...digests.flatMap((field) => [
          { [field]: digest("D") }, { [field]: digest("2").slice(1) }, { [field]: `${digest("2")}0` },
          { [field]: `sha256:${digest("2")}` }, { [field]: digest("g") }, { [field]: "" },
          { [field]: "postgresql://user:secret@host/db" }, { [field]: "SELECT 1" },
        ]),
        ...ids.flatMap((field) => [
          { [field]: "0" }, { [field]: "042" }, { [field]: "-1" }, { [field]: "1".repeat(17) },
          { [field]: "9007199254740993" }, { [field]: "" }, { [field]: 321 },
        ]),
        { phase: otherPhase(phase) },
        { phase: phase.toUpperCase() },
        { phase: "" },
        { run_attempt: "2" },
        { run_attempt: "01" },
        { run_attempt: 1 },
        { workflow_sha: sha("C") },
        { workflow_sha: sha("c").slice(1) },
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.3Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: "+002026-12-16T10:11:12.345Z" },
        { observed_at: "" },
        { observed_at: 1765879872345 },
        { extra: "x" },
        { url: "https://example.invalid" },
        { sql: "ALTER TABLE x ADD COLUMN y int" },
        { database_url: "postgresql://user:secret@host/db" },
        { binding: "BETTER_AUTH_SECRET=stub" },
        { endpoint: "ep-stub.neon.invalid" },
        { secret: "stub-secret" },
        { credential: "stub-credential" },
        ...(phase === "confirmed"
          ? [
              { intent_generation: "0" }, { intent_generation: "01" }, { intent_generation: "" },
              { intent_generation: 1700000000000001 },
              { intent_digest: digest("D") }, { intent_digest: `sha256:${digest("5")}` }, { intent_digest: "" },
              { version_digest: digest("D") }, { version_digest: digest("6").slice(1) }, { version_digest: "" },
            ]
          : []),
      ];
      const cases = [
        ...fieldCases.map((overrides) => ({ entry: bindingFor(desired, phase, overrides) })),
        { entry: bindingFor(boundFor(43), phase) },
        { entry: bindingFor(boundFor(42, otherHead), phase) },
        { entry: bindingFor(boundFor(42, boundHead, "feat/other"), phase) },
        // The other phase's record never stands in for this phase's.
        { entry: bindingFor(desired, otherPhase(phase)) },
        ...otherEntries().map((other) => ({ entry: other })),
        { entry: reordered },
        { entry: missing },
        { entry: withoutApproval },
        { entry: Object.create(entry) },
        { entry: Object.assign(Object.create(null), entry) },
        { entry: { ...entry, [Symbol("extra")]: "x" } },
        { entry: hidden },
        { entry: JSON.stringify(entry) },
        { entry: entryBytes },
        { entry: null },
        { phase: undefined },
        { phase: "Intent" },
        { phase: "confirmation" },
        { phase: Object(phase) },
        { phase: { toString: () => phase } },
        { phase: [phase] },
        { desired: boundFor(43) },
        { desired: boundFor(42, otherHead) },
        { desired: boundFor(42, boundHead, "feat/other") },
        // A Dependabot branch never binds a preview, even with a matching entry.
        { desired: dependabot, entry: bindingFor(dependabot, phase) },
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
        assert.deepEqual(await write(w, phase, { authorize, ...overrides }), refused("invalid-input"),
          JSON.stringify(overrides));
        assert.equal(w.calls.length, 0, JSON.stringify(overrides));
        assert.equal(asked, false);
      }
      for (const input of [undefined, null, "input", [entry]]) {
        assert.deepEqual(await writeDeploymentBinding(input), refused("invalid-input"));
      }
    });

    test("getters, throwing getters and proxies refuse safely", async () => {
      const w = world();
      const getter = { ...entry };
      Object.defineProperty(getter, "binding_digest", { enumerable: true, get: () => entry.binding_digest });
      const throwing = { ...entry };
      Object.defineProperty(throwing, "secret_generation", { enumerable: true, get: () => { throw new Error("detail"); } });
      const { proxy: revoked, revoke } = Proxy.revocable({ ...entry }, {});
      revoke();
      const base = { desired, phase, accessToken, request: w.request, authorize: assert.fail };
      for (const input of [
        { ...base, entry: getter },
        { ...base, entry: throwing },
        { ...base, entry: new Proxy({ ...entry }, {}) },
        { ...base, entry: new Proxy({ ...entry }, { ownKeys: () => { throw new Error("detail"); } }) },
        { ...base, entry: revoked },
        { ...base, entry, get accessToken() { throw new Error("detail"); } },
        { ...base, entry, get phase() { throw new Error("detail"); } },
        { accessToken, phase, request: w.request, entry, authorize: assert.fail, get desired() { throw new Error("detail"); } },
      ]) {
        assert.deepEqual(await writeDeploymentBinding(input), refused("invalid-input"));
      }
      assert.equal(w.calls.length, 0);
    });

    test("reads each input once and copies desired, phase and entry before the first await", async () => {
      const w = world();
      const mutableDesired = structuredClone(desired);
      const mutableEntry = { ...entry };
      const reads = { desired: 0, phase: 0 };
      const input = {
        get desired() {
          reads.desired++;
          return mutableDesired;
        },
        get phase() {
          reads.phase++;
          return phase;
        },
        accessToken,
        request: w.request,
        entry: mutableEntry,
        authorize: async () => true,
      };
      const pending = writeDeploymentBinding(input);
      mutableEntry.binding_digest = digest("9");
      mutableDesired.version.head_sha = otherHead;
      mutableDesired.branch.head_ref = "feat/other";
      input.entry = bindingFor(boundFor(43), phase);
      assert.equal((await pending).state, "created");
      assert.deepEqual(reads, { desired: 1, phase: 1 });
      assert.deepEqual(w.uploads()[0].bytes, entryBytes);
      assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
    });

    for (const [name, authorize] of [
      ["false", async () => false],
      ["the string true", async () => "true"],
      ["a boxed true", async () => Object(true)],
      ["one", async () => 1],
      ["a rejection", async () => { throw new Error("authority detail"); }],
      ["a synchronous throw", () => { throw new Error("authority detail"); }],
    ]) {
      test(`refuses when authority answers ${name}, without an upload`, async () => {
        const w = world();
        assert.deepEqual(await write(w, phase, { authorize }), refused("unauthorized"));
        assert.equal(w.uploads().length, 0);
        assert.equal(await unused(w, phase), true);
      });
    }

    test("asks authority exactly once and never again after a refusal", async () => {
      const w = world({ hooks: { upload: () => json(412, {}) } });
      let asked = 0;
      assert.deepEqual(await write(w, phase, { authorize: async () => ++asked > 0 }), refused("write-conflict"));
      assert.equal(asked, 1);
    });

    for (const [name, history] of [
      ["a live record", { live: { generation: "1600000000000001", bytes: entryBytes } }],
      ["a replaced noncurrent record", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
      ["only a soft-deleted record", { softDeleted: ["1600000000000001"] }],
      ["a live v1 record", { live: { generation: "1600000000000001", bytes: encode(v1Binding(phase)) } }],
    ]) {
      test(`keeps the single record: refuses beside ${name} without authorization or upload`, async () => {
        const w = world({ objects: { [key]: history } });
        let asked = false;
        assert.deepEqual(await write(w, phase, { authorize: async () => (asked = true) }), refused("history-present"));
        assert.equal(asked, false);
        assert.equal(w.uploads().length, 0);
        assert.equal(await unused(w, phase), false);
      });
    }

    test("a foreign bucket before authorization cannot receive a record", async () => {
      const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
      let asked = false;
      assert.deepEqual(await write(w, phase, { authorize: () => (asked = true) }), refused("unverified"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
    });

    test("reports a precondition failure as a conflict and does not retry", async () => {
      const w = world({ hooks: { upload: () => json(412, { error: { message: "provider detail" } }) } });
      assert.deepEqual(await write(w, phase), refused("write-conflict"));
      assert.equal(w.uploads().length, 1);
      assert.equal(w.calls.length, 4);
    });

    test("lets exactly one of two racing decisions create the record", async () => {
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
      const rival = bindingFor(desired, phase, { binding_digest: digest("8") });
      const results = await Promise.all([write(w, phase, { authorize }), write(w, phase, { authorize, entry: rival })]);
      assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
      assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
      assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
      assert.deepEqual((await read(w, phase)).entry, results[0].state === "created" ? entry : rival);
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
      assert.deepEqual(await write(w, phase, { authorize: async () => ++asked > 0 }), refused("write-unconfirmed"));
      assert.equal(asked, 1);
      assert.equal(w.calls.length, 4);
      assert.deepEqual(await read(w, phase), { generation: "1700000000000001", createdAt, entry });
      assert.deepEqual(await write(w, phase, { authorize: assert.fail }), refused("history-present"));
      assert.equal(w.uploads().length, 1);
    });

    test("a lost reply that stored nothing leaves the key unused, without a replay", async () => {
      const w = world({ hooks: { upload: () => { throw new TypeError("socket hang up"); } } });
      assert.deepEqual(await write(w, phase), refused("write-unconfirmed"));
      assert.equal(w.uploads().length, 1);
      assert.equal(await read(w, phase), undefined);
      assert.equal(await unused(w, phase), true);
    });

    for (const [name, hooks] of Object.entries({
      "a newer generation after the upload": { afterUpload: ({ write: store }) => store(key, entryBytes) },
      "a soft-deleted generation after the upload": { afterUpload: ({ at }) => at(key).softDeleted.push("1600000000000001") },
      "an upload naming a generation the history lacks": {
        upload: () => json(200, { bucket, name: key, generation: "1700000000000099" }),
      },
      "an upload naming the other phase's key": {
        upload: () => json(200, { bucket, name: siblingKey, generation: "1700000000000009" }),
      },
      "an upload naming another head's key": {
        upload: () => json(200, { bucket, name: deploymentBindingKey(environmentId, otherHead, phase), generation: "1700000000000009" }),
      },
      "readback content differing from the upload": {
        media: (_call, entryState) => media(entryState, entryState.live.generation, encode(entry, 1)),
      },
    })) {
      test(`refuses with ${name}`, async () => {
        const w = world({ hooks });
        assert.deepEqual(await write(w, phase), refused("write-unconfirmed"));
        assert.equal(w.uploads().length, 1);
      });
    }

    test("keeps every head of a PR and a sibling PR at the same head apart", async () => {
      const w = world();
      const nextHead = boundFor(42, sha("d"));
      const siblingPr = boundFor(43);
      assert.equal((await write(w, phase)).state, "created");
      for (const sibling of [nextHead, siblingPr, boundFor(42, otherHead)]) {
        assert.equal(await read(w, phase, { desired: sibling }), undefined);
        assert.equal(await unused(w, phase, { desired: sibling }), true);
        assert.deepEqual(await write(w, phase, { desired: sibling }), refused("invalid-input"));
      }
      for (const sibling of [nextHead, siblingPr]) {
        assert.equal((await write(w, phase, { desired: sibling, entry: bindingFor(sibling, phase) })).state, "created");
      }
      assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
        key, deploymentBindingKey(environmentId, sha("d"), phase), deploymentBindingKey(siblingPr.environment_id, boundHead, phase),
      ]);
      assert.deepEqual((await read(w, phase)).entry, entry);
      // The sibling PR's record at the same head is not this PR's.
      assert.equal((await read(w, phase, { desired: siblingPr })).entry.pr_number, "43");
    });

    test("no other phase or record kind blocks or stands in for this record", async () => {
      const w = world();
      w.write(siblingKey, siblingBytes);
      for (const other of otherKeys) w.write(other, entryBytes);
      w.write(deploymentBindingKey(environmentId, otherHead, phase), encode(bindingFor(boundFor(42, otherHead), phase)));
      assert.equal(await unused(w, phase), true);
      assert.equal(await read(w, phase), undefined);
      assert.equal((await write(w, phase)).state, "created");
      assert.deepEqual(w.at(siblingKey).live.bytes, siblingBytes);
      assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [key]);
    });

    test("never returns provider data or credentials", async () => {
      for (const hooks of [
        { upload: () => json(503, { error: { message: `provider detail ${accessToken}` } }) },
        { list: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
        { media: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
      ]) {
        const result = await write(world({ hooks }), phase);
        assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
        assert.doesNotMatch(JSON.stringify(result), /provider|stub-access-token/);
      }
    });
  });

  describe(`readDeploymentBinding (${phase})`, () => {
    test("reads the sole original generation, pinned across metadata, content and listing", async () => {
      const w = stored(key, entryBytes);
      assert.deepEqual(await read(w, phase), { generation: "1700000000000001", createdAt, entry });
      assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
      assert.ok(w.calls.every(({ init }) => init.method === "GET"));
    });

    test("is undefined for a missing record, even beside the other phase at the same head", async () => {
      assert.equal(await read(world(), phase), undefined);
      const w = stored(siblingKey, siblingBytes);
      assert.equal(await read(w, phase), undefined);
      assert.equal(await unused(w, phase), true);
    });

    for (const [name, mutate] of Object.entries({
      "a replaced generation": (w) => w.write(key, entryBytes),
      "an earlier noncurrent generation": (w) => w.at(key).noncurrent.push({ generation: "1600000000000001", bytes: entryBytes }),
      "a soft-deleted generation": (w) => w.at(key).softDeleted.push("1600000000000001"),
      "another object under the prefix": (w) => w.write(`${key}.bak`, entryBytes),
    })) {
      test(`is undefined beside ${name}`, async () => {
        const w = stored(key, entryBytes);
        mutate(w);
        assert.equal(await read(w, phase), undefined);
      });
    }

    for (const [name, bytes] of Object.entries({
      "indented JSON": encode(entry, 1),
      "reordered fields": encode(Object.fromEntries(Object.entries(entry).reverse())),
      "an extra field": encode({ ...entry, extra: "x" }),
      "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...entryBytes]),
      "a trailing newline": new Uint8Array([...entryBytes, 0x0a]),
      "escaped but equal text": new TextEncoder().encode(
        new TextDecoder().decode(entryBytes).replace('"binding_digest"', '"binding\\u005fdigest"')
      ),
      "an oversized body": encode({ ...entry, head_ref: "x".repeat(5 * 1024) }),
      "another head": encode(bindingFor(boundFor(42, otherHead), phase)),
      "another PR": encode(bindingFor(boundFor(43), phase)),
      "another branch": encode(bindingFor(boundFor(42, boundHead, "feat/other"), phase)),
      "another schema": encode(bindingFor(desired, phase, { schema: "workspace-preview-runtime-binding/v3" })),
      "a v1 record": encode(v1Binding(phase)),
      "a record without a callback origin digest": encode(withoutOriginDigest(bindingFor(desired, phase))),
      "the other phase's record": siblingBytes,
      "a preview change": encode(changeFor(desired)),
      "a deployment confirmation": encode(confirmationFor(desired)),
      "an uppercase binding digest": encode(bindingFor(desired, phase, { binding_digest: digest("D") })),
      "a second rollout attempt": encode(bindingFor(desired, phase, { run_attempt: "2" })),
      "a second-precision observation": encode(bindingFor(desired, phase, { observed_at: "2026-12-16T10:11:12Z" })),
      "an observation after the bucket created it": encode(bindingFor(desired, phase, { observed_at: "2026-12-16T10:11:12.530Z" })),
    })) {
      test(`is undefined for ${name}`, async () => {
        const w = stored(key, bytes);
        assert.equal(await read(w, phase), undefined);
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
        assert.equal(await read(w, phase), undefined);
      });
    }

    test("is undefined for bad input, without a request", async () => {
      const w = stored(key, entryBytes);
      const dependabot = boundFor(42, boundHead, "dependabot/github_actions/x");
      for (const overrides of [
        { desired: undefined },
        { desired: { ...desired, extra: true } },
        { desired: dependabot },
        { phase: undefined },
        { phase: "Confirmed" },
        { phase: Object(phase) },
        { accessToken: "bad token" },
        { request: undefined },
      ]) {
        assert.equal(await read(w, phase, overrides), undefined);
        assert.equal(await unused(w, phase, overrides), false);
      }
      for (const input of [undefined, null, "input"]) {
        assert.equal(await readDeploymentBinding(input), undefined);
        assert.equal(await unusedDeploymentBinding(input), false);
      }
      assert.equal(
        await readDeploymentBinding({ desired, phase, request: w.request, get accessToken() { throw new Error("detail"); } }),
        undefined
      );
      assert.equal(
        await unusedDeploymentBinding({ desired, request: w.request, accessToken, get phase() { throw new Error("detail"); } }),
        false
      );
      assert.equal(w.calls.length, 0);
    });

    test("a record stored for another branch of the same head is not this record", async () => {
      const w = stored(key, encode(bindingFor(boundFor(42, boundHead, "feat/other"), phase)));
      assert.equal(await read(w, phase), undefined);
      assert.notEqual(await read(w, phase, { desired: boundFor(42, boundHead, "feat/other") }), undefined);
    });
  });

  describe(`unusedDeploymentBinding (${phase})`, () => {
    test("is true for an empty history in the verified bucket, with reads only", async () => {
      const w = world();
      assert.equal(await unused(w, phase), true);
      assert.deepEqual(shapes(w), ["bucket", "list versions", "list softDeleted"]);
      assert.ok(w.calls.every(({ init }) => init.method === "GET"));
    });

    for (const [name, objects] of Object.entries({
      "a live object": { [key]: { live: { generation: "1600000000000001", bytes: entryBytes } } },
      "a noncurrent generation": { [key]: { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] } },
      "only a soft-deleted generation": { [key]: { softDeleted: ["1600000000000001"] } },
      // A retired v1 record still occupies its key: no v2 record may follow it.
      "a live v1 record": { [key]: { live: { generation: "1600000000000001", bytes: encode(v1Binding(phase)) } } },
      "a noncurrent v1 record": {
        [key]: { noncurrent: [{ generation: "1600000000000001", bytes: encode(v1Binding(phase)) }] },
      },
    })) {
      test(`is false with ${name}`, async () => {
        assert.equal(await unused(world({ objects }), phase), false);
      });
    }

    test("is false for a foreign bucket project", async () => {
      const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
      assert.equal(await unused(w, phase), false);
    });
  });
}

describe("deployment binding phases", () => {
  test("store exactly the canonical JSON in canonical field order", async () => {
    const commonText = (phase) =>
      `{"schema":"workspace-preview-runtime-binding/v2","repository_id":"${repositoryId}","pr_number":"42",` +
      `"environment_id":"${environmentId}","head_sha":"${boundHead}","head_ref":"feat/pr-42",` +
      `"vercel_deployment_id":"dpl_bound42","neon_project_id":"stub-project","neon_branch_id":"br-stub-42",` +
      `"writer_endpoint":"${digest("2")}","callback_origin_digest":"${digest("7")}",` +
      `"image_digest":"sha256:${digest("1")}",` +
      `"approval_generation":"1680000000000001","build_generation":"1690000000000001",` +
      `"secret_generation":"1695000000000001","binding_digest":"${digest("3")}",` +
      `"workflow_id":"321","workflow_sha":"${sha("c")}","run_id":"9001","run_attempt":"1",` +
      `"phase":"${phase}","observed_at":"2026-12-16T10:11:12.345Z"`;
    const w = world();
    await write(w, "intent");
    await write(w, "confirmed");
    const [intent, confirmed] = w.uploads().map(({ bytes }) => new TextDecoder().decode(bytes));
    assert.equal(intent, `${commonText("intent")}}`);
    assert.equal(
      confirmed,
      `${commonText("confirmed")},"intent_generation":"1700000000000001","intent_digest":"${digest("5")}",` +
        `"version_digest":"${digest("6")}"}`
    );
  });

  test("each record names its own phase, so an intent relabelled as confirmed is still refused", async () => {
    const w = world();
    const relabelled = { ...bindingIntentFor(desired), phase: "confirmed" };
    assert.deepEqual(await write(w, "intent", { entry: relabelled }), refused("invalid-input"));
    assert.deepEqual(await write(w, "confirmed", { entry: relabelled }), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
    const crossed = world();
    crossed.write(keyOf("intent"), encode(bindingConfirmedFor(desired, {})));
    crossed.write(keyOf("confirmed"), encode(relabelled));
    assert.equal(await read(crossed, "intent"), undefined);
    assert.equal(await read(crossed, "confirmed"), undefined);
  });

  test("never mixes the phases: neither record, key nor field set stands in for the other", async () => {
    const intent = bindingIntentFor(desired);
    const confirmed = bindingConfirmedFor(desired);
    const w = world();
    assert.deepEqual(await write(w, "confirmed", { entry: intent }), refused("invalid-input"));
    assert.deepEqual(await write(w, "intent", { entry: confirmed }), refused("invalid-input"));
    // A confirmed record with the intent's fields in any other place.
    const { intent_generation, intent_digest, version_digest, ...rest } = confirmed;
    const shuffled = { schema: rest.schema, intent_generation, ...Object.fromEntries(Object.entries(rest).slice(1)), intent_digest, version_digest };
    assert.deepEqual(await write(w, "confirmed", { entry: shuffled }), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
    // The intent's bytes at the confirmed key and the reverse are never read.
    const crossed = world();
    crossed.write(keyOf("confirmed"), encode(intent));
    crossed.write(keyOf("intent"), encode(confirmed));
    assert.equal(await read(crossed, "intent"), undefined);
    assert.equal(await read(crossed, "confirmed"), undefined);
    // Both phases of one head stand side by side.
    assert.equal((await write(w, "intent")).state, "created");
    assert.equal((await write(w, "confirmed")).state, "created");
    assert.deepEqual((await read(w, "intent")).entry, intent);
    assert.deepEqual((await read(w, "confirmed")).entry, confirmed);
  });

  test("a record on the longest branch with the longest identifiers stays within the size limit", async () => {
    const longDesired = boundFor(42, boundHead, `feat/${"x".repeat(195)}`);
    const longest = {
      vercel_deployment_id: `dpl_${"x".repeat(64)}`,
      neon_project_id: `p${"x".repeat(99)}`,
      neon_branch_id: `br-${"x".repeat(70)}`,
      approval_generation: "9".repeat(20),
      build_generation: "9".repeat(20),
      secret_generation: "9".repeat(20),
      workflow_id: "9".repeat(15),
      run_id: "9".repeat(15),
    };
    const w = world();
    for (const phase of phases) {
      const long = bindingFor(longDesired, phase, phase === "confirmed" ? { ...longest, intent_generation: "9".repeat(20) } : longest);
      assert.ok(encode(long).byteLength <= 4 * 1024);
      assert.equal((await write(w, phase, { desired: longDesired, entry: long })).state, "created");
    }
  });
});

describe("storage keeps deployment bindings apart from every other record", () => {
  const foreign = "wp-000000-42";
  const writers = Object.keys(storage).filter((name) => name.startsWith("create"));
  const histories = Object.keys(storage).filter((name) => /^read[A-Za-z]*History$/.test(name));
  const intentKey = keyOf("intent");
  const confirmedKey = keyOf("confirmed");
  const intentBytes = encode(bindingIntentFor(desired));
  const confirmedBytes = encode(bindingConfirmedFor(desired));

  test("exposes exactly one binding writer and one binding history", () => {
    assert.deepEqual(writers.filter((name) => /DeploymentBinding/.test(name)), ["createDeploymentBindingRecord"]);
    assert.deepEqual(histories.filter((name) => /DeploymentBinding/.test(name)), ["readDeploymentBindingHistory"]);
  });

  test("the binding history reports both histories of either phase, soft-deleted generations included", async () => {
    for (const key of [intentKey, confirmedKey]) {
      const w = world({ objects: { [key]: {
        live: { generation: "1600000000000003", bytes: intentBytes },
        noncurrent: [{ generation: "1600000000000002", bytes: intentBytes }],
        softDeleted: ["1600000000000001"],
      } } });
      assert.deepEqual(await readDeploymentBindingHistory({ key, accessToken, request: w.request }), {
        stored: ["1600000000000002", "1600000000000003"],
        softDeleted: ["1600000000000001"],
      });
      assert.ok(w.calls.every(({ init }) => init.method === "GET"));
    }
  });

  test("the binding history refuses every key but exactly a binding key, without a request", async () => {
    const w = world();
    for (const target of [undefined, 42, `${intentKey}.bak`, `preview-runtime-bindings/v1/${foreign}/${boundHead}/intent.json`,
      `preview-runtime-bindings/v1/${environmentId}/${boundHead}/other.json`, `preview-runtime-bindings/v1/${environmentId}/${boundHead}/`,
      "preview-runtime-bindings/v1/", ...otherKeys]) {
      await assert.rejects(readDeploymentBindingHistory({ key: target, accessToken, request: w.request }), {
        reason: "invalid-input",
      });
    }
    await assert.rejects(readDeploymentBindingHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readDeploymentBindingHistory({ key: intentKey, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the binding writer reaches only canonical records of the head and phase its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [target, bytes] of [
      ...otherKeys.flatMap((other) => [[other, intentBytes], [other, confirmedBytes]]),
      [intentKey, confirmedBytes],
      [confirmedKey, intentBytes],
      [deploymentBindingKey(environmentId, otherHead, "intent"), intentBytes],
      [deploymentBindingKey(boundFor(43).environment_id, boundHead, "intent"), intentBytes],
      [`preview-runtime-bindings/v1/${foreign}/${boundHead}/intent.json`, encode({ ...bindingIntentFor(desired), environment_id: foreign })],
      [`preview-runtime-bindings/v0/${environmentId}/${boundHead}/intent.json`, intentBytes],
      ...otherEntries().map((other) => [intentKey, encode(other)]),
      [intentKey, encode(bindingIntentFor(desired), 2)],
      [intentKey, encode(bindingIntentFor(desired, { head_ref: "main" }))],
      [intentKey, encode(bindingIntentFor(boundFor(42, boundHead, "dependabot/npm_and_yarn/x")))],
      [confirmedKey, encode(bindingConfirmedFor(desired, { version_digest: "" }))],
      [intentKey, new Uint8Array(0)],
      [intentKey, Array.from(intentBytes)],
      [intentKey, new Uint8Array(5 * 1024)],
      [undefined, intentBytes],
    ]) {
      assert.deepEqual(await createDeploymentBindingRecord({ ...source, key: target, bytes }), refused("invalid-input"),
        String(target));
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the head and phase by key; the journal also pins the branch.
    const moved = encode(bindingIntentFor(boundFor(42, boundHead, "feat/other")));
    assert.equal((await createDeploymentBindingRecord({ ...source, key: intentKey, bytes: moved })).state, "created");
  });

  test("the binding writer refuses a throwing input without a request", async () => {
    const w = world();
    const value = { key: intentKey, accessToken, request: w.request, authorize: assert.fail, get bytes() { throw new Error("detail"); } };
    assert.deepEqual(await createDeploymentBindingRecord(value), refused("invalid-input"));
    assert.deepEqual(await createDeploymentBindingRecord(undefined), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("the binding writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(intentBytes);
    const pending = createDeploymentBindingRecord({ key: intentKey, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, intentBytes);
  });

  test("every other writer and history refuses a binding key and binding bytes", async () => {
    const w = world();
    for (const name of writers.filter((writer) => writer !== "createDeploymentBindingRecord")) {
      for (const [target, bytes] of [[intentKey, intentBytes], [confirmedKey, confirmedBytes]]) {
        assert.deepEqual(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes }),
          refused("invalid-input"),
          `${name} ${target}`
        );
      }
    }
    for (const name of histories) {
      if (name === "readDeploymentBindingHistory") continue;
      for (const target of [intentKey, confirmedKey]) {
        await assert.rejects(storage[name]({ key: target, accessToken, request: w.request }), { reason: "invalid-input" }, name);
      }
    }
    assert.equal(w.calls.length, 0);
  });

  test("the migration journal and the binding journal never read or write each other's records", async () => {
    const w = world();
    for (const phase of phases) {
      const source = { desired, phase, accessToken, request: w.request, authorize: assert.fail };
      assert.deepEqual(await writePreviewMigration({ ...source, entry: bindingFor(desired, phase) }), refused("invalid-input"));
      assert.deepEqual(
        await writeDeploymentBinding({ ...source, entry: phase === "intent" ? migrationIntentFor(desired) : migrationConfirmedFor(desired) }),
        refused("invalid-input")
      );
    }
    assert.equal(w.calls.length, 0);
    const crossed = world();
    for (const phase of phases) {
      crossed.write(previewMigrationKey(environmentId, boundHead, phase), encode(bindingFor(desired, phase)));
    }
    for (const phase of phases) {
      assert.equal(await readPreviewMigration({ desired, phase, accessToken, request: crossed.request }), undefined);
      assert.equal(await read(crossed, phase), undefined);
      assert.equal(await unused(crossed, phase), true);
    }
  });

  test("ordinary replacement and the unused check cannot target a binding", async () => {
    const w = stored(intentKey, intentBytes);
    for (const key of [intentKey, confirmedKey]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", intentBytes), {
        reason: "invalid-scope",
      });
      assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    }
    assert.equal(w.calls.length, 0);
  });
});
