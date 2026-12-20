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
import { previewRunPermission } from "./preview-run-permission.mjs";
import { previewRunStartKey } from "./preview-run-start-journal.mjs";
import {
  previewStatusKey,
  previewStatusReceiptKey,
  previewStatusSchema,
  readPreviewStatusIntent,
  unusedPreviewStatusIntent,
  writePreviewStatusIntent,
} from "./preview-status-journal.mjs";
import {
  beforeDigest,
  coverageTargetFor,
  evidenceDigest,
  historyDigest,
  runtimeGeneration,
  statusDesiredFor,
  statusHead,
  statusIntentFor,
} from "./preview-status-journal.test-utils.mjs";
import { parsePreviewStatusKey } from "./preview-status-record.mjs";
import { queueRemovalKey } from "./queue-removal-record.mjs";
import * as storage from "./record-storage-write.mjs";
import { imageRepositoryStepId, retirementKey } from "./retirement-record.mjs";
import { rolloutProgressKey } from "./rollout-progress-journal.mjs";
import { progressFor } from "./rollout-progress-journal.test-utils.mjs";
import { repositoryId } from "./target.mjs";

const { createPreviewStatusRecord, readPreviewStatusHistory, replaceStoredRecord, unusedRecordKey } = storage;

const desired = statusDesiredFor();
const target = coverageTargetFor(desired);
const environmentId = desired.environment_id;
const otherHead = sha("a");
const otherGeneration = digest("f");
const otherBefore = digest("5");
const key = previewStatusKey(environmentId, statusHead, beforeDigest);
const createdAt = "2026-12-16T10:11:12.529Z";
const entry = statusIntentFor(desired);
const entryBytes = encode(entry);

const input = (w, overrides = {}) => ({ desired, target, beforeDigest, accessToken, request: w.request, ...overrides });
const write = (w, overrides = {}) =>
  writePreviewStatusIntent(input(w, { entry, authorize: async () => true, ...overrides }));
const read = (w, overrides = {}) => readPreviewStatusIntent(input(w, overrides));
const unused = (w, overrides = {}) => unusedPreviewStatusIntent(input(w, overrides));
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
  previewChangeKey(environmentId, statusHead),
  rolloutProgressKey(environmentId, statusHead, "image"),
  deploymentRequestKey(environmentId, statusHead),
  deploymentConfirmationKey(environmentId, statusHead),
  previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest),
  previewRunStartKey(environmentId, statusHead, runtimeGeneration, "1351"),
  previewStatusReceiptKey(environmentId, statusHead, beforeDigest),
];

describe("previewStatusKey", () => {
  test("names one pre-POST status history of an environment at one head outside every other record and stack prefix", () => {
    assert.equal(previewStatusSchema, "workspace-preview-status/v1");
    assert.equal(
      key,
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/${beforeDigest}.json`
    );
    const keys = [
      key,
      previewStatusKey(environmentId, otherHead, beforeDigest),
      previewStatusKey(environmentId, statusHead, otherBefore),
      previewStatusKey(statusDesiredFor(43).environment_id, statusHead, beforeDigest),
    ];
    assert.equal(new Set(keys).size, keys.length);
    for (const name of keys) {
      assert.equal([...keys, ...otherKeys].filter((other) => other.startsWith(name)).length, 1, name);
      assert.ok(otherKeys.every((other) => !name.startsWith(other)));
      assert.ok(!name.startsWith(`${desired.resources.state.stack}/`));
    }
    assert.deepEqual(parsePreviewStatusKey(key), {
      environmentId,
      headSha: statusHead,
      beforeDigest,
    });
  });

  test("throws a TypeError for anything but an environment ID, a full head SHA and a lowercase hex digest", () => {
    for (const value of [undefined, "", "wp-../x", `${environmentId}/x`, 42, Object(environmentId)]) {
      assert.throws(() => previewStatusKey(value, statusHead, beforeDigest), TypeError);
    }
    for (const value of [undefined, "", sha("B"), statusHead.slice(1), `${statusHead}0`, Object(statusHead),
      { toString: () => statusHead }]) {
      assert.throws(() => previewStatusKey(environmentId, value, beforeDigest), TypeError);
    }
    for (const value of [undefined, "", digest("E"), digest("g"), beforeDigest.slice(1), `${beforeDigest}0`,
      `sha256:${beforeDigest}`, Object(beforeDigest), "passed", "all", "9001"]) {
      assert.throws(() => previewStatusKey(environmentId, statusHead, value), TypeError);
    }
  });

  test("parses only exactly a status intent key", () => {
    const tail = `${statusHead}/${beforeDigest}`;
    for (const name of [
      undefined,
      42,
      `preview-e2e-statuses/v0/${environmentId}/${tail}.json`,
      `preview-e2e-statuses/v1/${environmentId}/${sha("B")}/${beforeDigest}.json`,
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/${digest("E")}.json`,
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/${digest("g")}.json`,
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/${runtimeGeneration}/${beforeDigest}.json`,
      `preview-e2e-statuses/v1/${environmentId}/${tail}/passed.json`,
      `preview-e2e-statuses/v1/${environmentId}/${tail}.json/x`,
      `preview-e2e-statuses/v1/${environmentId}/${tail}`,
      `preview-e2e-statuses/v1/${environmentId}.json`,
      `/preview-e2e-statuses/v1/${environmentId}/${tail}.json`,
      `preview-e2e-statuses/v1/x/${tail}.json`,
      ...otherKeys,
    ]) {
      assert.equal(parsePreviewStatusKey(name), undefined, String(name));
    }
  });
});

describe("writePreviewStatusIntent", () => {
  test("creates the intent once, authorizes just before the upload and reads it back pinned", async () => {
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

  test("stores exactly the canonical JSON in exact previewRunPermission plus status field order", async () => {
    const permission = previewRunPermission(
      {
        workflowId: "654",
        target,
        proof: {
          demand: { requested: { head_ref: desired.branch.head_ref, flows: "checkout-office,payments,admin" } },
          migration: { proof: { id: "confirmed" } },
          publication: {
            approvalGeneration: "1680000000000001",
            claim: {
              repository_id: String(repositoryId),
              workflow_id: "321",
              workflow_sha: sha("c"),
              run_id: "9001",
              run_attempt: "1",
            },
            target: { id: "t" },
            stage: { id: "s" },
          },
        },
      },
      { historyDigest },
      "checkout-office,payments,admin",
    );
    const expectedOrder = [
      "schema",
      ...Object.keys(permission),
      "kind",
      "evidence_digest",
      "before_digest",
      "observed_at",
    ];
    assert.deepEqual(Object.keys(entry), expectedOrder);
    const w = world();
    await write(w);
    assert.equal(
      new TextDecoder().decode(w.uploads()[0].bytes),
      `{"schema":"workspace-preview-status/v1","repository_id":"${repositoryId}","pr_number":"42",` +
        `"environment_id":"${environmentId}","head_ref":"feat/pr-42","head_sha":"${statusHead}",` +
        `"deployment_id":"dpl_preview42","generation":"${runtimeGeneration}",` +
        `"approval_generation":"1680000000000001","workflow_id":"321","controller_sha":"${sha("c")}",` +
        `"run_id":"9001","run_attempt":"1","e2e_workflow_id":"654",` +
        `"requested_flows":"checkout-office,payments,admin","flows":"checkout-office,payments,admin",` +
        `"history_digest":"${historyDigest}","publication_digest":"${digest("8")}",` +
        `"kind":"passed","evidence_digest":"${evidenceDigest}","before_digest":"${beforeDigest}",` +
        `"observed_at":"2026-12-16T10:11:12.345Z"}`
    );
  });

  test("accepts every canonical kind and flow selection pair", async () => {
    for (const [kind, requested_flows, flows] of [
      ["passed", "all", "all"],
      ["passed", "payments", "payments"],
      ["passed", "checkout-office,payments,admin", "checkout-office,payments,admin"],
      ["failed", "all", "all"],
      ["failed", "all", "webkit"],
      ["failed", "all", "checkout-cowork,public-site"],
      ["failed", "payments", "payments"],
      ["failed", "checkout-office,payments,admin", "payments,admin"],
      ["failed", "checkout-office,payments,admin", "checkout-office,payments,admin"],
      ["skipped-none", "none", "none"],
    ]) {
      const w = world();
      const intent = statusIntentFor(desired, { kind, requested_flows, flows });
      assert.equal((await write(w, { entry: intent })).state, "created", `${kind} ${requested_flows} ${flows}`);
      assert.deepEqual((await read(w)).entry, intent);
    }
  });

  test("accepts an observation at the bucket's own creation instant and refuses one a millisecond later", async () => {
    const w = world();
    const atCreation = statusIntentFor(desired, { observed_at: createdAt });
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
    const late = statusIntentFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" });
    assert.deepEqual(await write(world(), { entry: late }), refused("write-unconfirmed"));
  });

  test("derives the key from desired, target and beforeDigest alone and ignores supplied key, flows, kind, run, approval, generation, ref or URL", async () => {
    const w = world();
    const result = await write(w, {
      key: previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest),
      bucket: "other-bucket",
      environmentId: statusDesiredFor(43).environment_id,
      headSha: otherHead,
      prNumber: "43",
      generation: otherGeneration,
      approvalGeneration: "1680000000000099",
      runId: "9999",
      runAttempt: "2",
      kind: "failed",
      flows: "webkit",
      workflow: "other.yml",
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
    Object.defineProperty(withGetter, "run_id", { enumerable: true, get: () => "9001" });
    const hidden = { ...entry };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "x" });
    const targetGetter = { ...target };
    Object.defineProperty(targetGetter, "generation", { enumerable: true, get: () => runtimeGeneration });
    const ids = ["workflow_id", "run_id", "e2e_workflow_id"];
    const dependabot = statusDesiredFor(42, statusHead, "dependabot/npm_and_yarn/x-1.2.3");
    const allFlowsExplicit =
      "checkout-cowork,checkout-meeting-room,checkout-office,checkout-table,payments,discounts," +
      "referrals,agent-booking,account,admin,email-campaigns,access-codes,public-site,webkit";
    const cases = [
      ...[
        { schema: "workspace-preview-status/v2" },
        { schema: "workspace-preview-dispatch/v1" },
        { repository_id: "1" },
        { repository_id: Number(entry.repository_id) },
        { pr_number: "43" },
        { pr_number: "042" },
        { environment_id: statusDesiredFor(43).environment_id },
        // Branch, head, deployment, generation and before_digest are exactly the bound ones.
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
        ...["approval_generation", ...ids].flatMap((field) => [
          { [field]: "0" }, { [field]: "01" }, { [field]: "-1" }, { [field]: "1.5" }, { [field]: " 1" },
          { [field]: "1e3" }, { [field]: "1".repeat(21) }, { [field]: "" }, { [field]: 321 },
        ]),
        // GitHub IDs stay within the safe integer range.
        ...ids.flatMap((field) => [{ [field]: "9007199254740992" }, { [field]: "18446744073709551615" }]),
        { e2e_workflow_id: "321" },
        { run_attempt: "2" },
        { run_attempt: "0" },
        { run_attempt: 1 },
        { controller_sha: sha("C") },
        { controller_sha: "main" },
        // The controller never publishes from the commit under test.
        { controller_sha: statusHead },
        // Strict kind / requested_flows / flows coupling.
        { kind: "success" },
        { kind: "failure" },
        { kind: "error" },
        { kind: "pending" },
        { kind: "restored" },
        { kind: "partial" },
        { kind: "running" },
        { kind: "same-tree-passed" },
        { kind: "PASSED" },
        { kind: "" },
        // passed requires flows === requested_flows canonical non-none.
        { kind: "passed", requested_flows: "checkout-office,payments,admin", flows: "payments,admin" },
        { kind: "passed", requested_flows: "all", flows: "webkit" },
        { kind: "passed", requested_flows: "payments", flows: "all" },
        { kind: "passed", requested_flows: "none", flows: "none" },
        { kind: "passed", requested_flows: "all", flows: "none" },
        { kind: "passed", requested_flows: "admin,payments", flows: "admin,payments" },
        { kind: "passed", requested_flows: "payments, admin", flows: "payments, admin" },
        { kind: "passed", requested_flows: "payments,payments", flows: "payments,payments" },
        { kind: "passed", requested_flows: allFlowsExplicit, flows: allFlowsExplicit },
        { kind: "passed", requested_flows: "unknown-flow", flows: "unknown-flow" },
        { kind: "passed", requested_flows: "", flows: "" },
        // failed requires nonempty canonical subset of requested_flows.
        { kind: "failed", requested_flows: "none", flows: "none" },
        { kind: "failed", requested_flows: "all", flows: "none" },
        { kind: "failed", requested_flows: "none", flows: "payments" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "webkit" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "all" },
        { kind: "failed", requested_flows: "payments", flows: "payments,admin" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "admin,payments" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "payments, admin" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "payments,admin," },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: " payments,admin" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "payments,payments,admin" },
        { kind: "failed", requested_flows: allFlowsExplicit, flows: "payments" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: "" },
        { kind: "failed", requested_flows: "checkout-office,payments,admin", flows: ["payments", "admin"] },
        // skipped-none requires both literally "none".
        { kind: "skipped-none", requested_flows: "all", flows: "none" },
        { kind: "skipped-none", requested_flows: "none", flows: "all" },
        { kind: "skipped-none", requested_flows: "none", flows: "payments" },
        { kind: "skipped-none", requested_flows: "payments", flows: "payments" },
        { kind: "skipped-none", requested_flows: " none", flows: "none" },
        { kind: "skipped-none", requested_flows: "none", flows: "none " },
        // Strict lowercase 64-hex digests.
        ...["history_digest", "publication_digest", "evidence_digest"].flatMap((field) => [
          { [field]: digest("D") },
          { [field]: digest("g") },
          { [field]: digest("8").slice(1) },
          { [field]: `${digest("8")}0` },
          { [field]: `sha256:${digest("8")}` },
          { [field]: "" },
        ]),
        { observed_at: "2026-12-16T10:11:12Z" },
        { observed_at: "2026-12-16T10:11:12.345+00:00" },
        { observed_at: "2026-02-30T10:11:12.345Z" },
        { observed_at: 1765879872345 },
        // Posted body, description, tokens and URL stay out of the record.
        { extra: "x" },
        { description: "Protected preview E2E passed" },
        { target_url: "https://github.com/example/repo/actions/runs/9001" },
        { body: '{"state":"success"}' },
        { token: accessToken },
        { url: "https://example.invalid" },
      ].map((overrides) => ({ entry: statusIntentFor(desired, overrides) })),
      { entry: statusIntentFor(statusDesiredFor(43)) },
      { entry: statusIntentFor(statusDesiredFor(42, otherHead)) },
      { entry: statusIntentFor(statusDesiredFor(42, statusHead, "feat/other")) },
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
      // The desired environment names the live branch and head.
      { desired: statusDesiredFor(43) },
      { desired: statusDesiredFor(42, otherHead) },
      { desired: statusDesiredFor(42, statusHead, "feat/other") },
      // A Dependabot branch never writes a status intent, even with a matching entry.
      { desired: dependabot, entry: statusIntentFor(dependabot) },
      { desired: changedDesired },
      { desired: { ...desired, extra: true } },
      { desired: undefined },
      { desired: environmentId },
      // The coverage target is the five-string proof of this environment at this head.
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
      assert.deepEqual(await write(w, { authorize, ...overrides }), refused("invalid-input"), `${index} ${JSON.stringify(overrides)}`);
      assert.equal(w.calls.length, 0, JSON.stringify(overrides));
      assert.equal(asked, false);
    }
    for (const value of [undefined, null, "input", [entry]]) {
      assert.deepEqual(await writePreviewStatusIntent(value), refused("invalid-input"));
    }
  });

  test("an intent on the longest branch with the longest selections stays within the size limit", async () => {
    const longDesired = statusDesiredFor(42, statusHead, `feat/${"x".repeat(195)}`);
    const most = "checkout-cowork,checkout-meeting-room,checkout-office,checkout-table,payments,discounts," +
      "referrals,agent-booking,account,admin,email-campaigns,access-codes,public-site";
    const long = statusIntentFor(longDesired, {
      deployment_id: `dpl_${"x".repeat(64)}`,
      requested_flows: most,
      flows: most,
    });
    const longTarget = coverageTargetFor(longDesired, { deployment_id: long.deployment_id });
    assert.ok(encode(long).byteLength <= 4 * 1024);
    assert.equal((await write(world(), { desired: longDesired, target: longTarget, entry: long })).state, "created");
  });

  test("throwing getters and proxies refuse safely", async () => {
    const w = world();
    const throwing = { ...entry };
    Object.defineProperty(throwing, "run_id", { enumerable: true, get: () => { throw new Error("detail"); } });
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
      assert.deepEqual(await writePreviewStatusIntent(value), refused("invalid-input"));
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
    const pending = writePreviewStatusIntent(value);
    mutableEntry.kind = "failed";
    mutableEntry.flows = "admin";
    mutableEntry.before_digest = otherBefore;
    mutableTarget.generation = otherGeneration;
    mutableTarget.deployment_id = "dpl_other42";
    mutableDesired.version.head_sha = otherHead;
    mutableDesired.branch.head_ref = "feat/other";
    value.entry = statusIntentFor(statusDesiredFor(43));
    assert.equal((await pending).state, "created");
    assert.deepEqual(reads, { desired: 1, target: 1, beforeDigest: 1 });
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), key);
  });

  test("an entry edited while authority decides still stores the copy taken before the first await", async () => {
    const w = world();
    const mutableEntry = { ...entry };
    const authorize = async () => {
      mutableEntry.kind = "failed";
      mutableEntry.flows = "checkout-office";
      mutableEntry.run_id = "9002";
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
    ["a live intent", { live: { generation: "1600000000000001", bytes: entryBytes } }],
    ["a replaced noncurrent intent", { noncurrent: [{ generation: "1600000000000001", bytes: entryBytes }] }],
    ["only a soft-deleted intent", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single intent: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [key]: history } });
      let asked = false;
      assert.deepEqual(await write(w, { authorize: async () => (asked = true) }), refused("history-present"));
      assert.equal(asked, false);
      assert.equal(w.uploads().length, 0);
      assert.equal(await unused(w), false);
    });
  }

  test("an intent for another kind, flow selection, run, approval or runtime generation on the same beforeDigest is refused once any intent exists", async () => {
    const w = stored();
    const otherGenTarget = coverageTargetFor(desired, { generation: otherGeneration });
    for (const overrides of [
      { entry: statusIntentFor(desired, { kind: "failed", flows: "admin" }) },
      { entry: statusIntentFor(desired, { kind: "skipped-none", requested_flows: "none", flows: "none" }) },
      { entry: statusIntentFor(desired, { run_id: "9002", approval_generation: "1680000000000002" }) },
      { target: otherGenTarget, entry: statusIntentFor(desired, {}, otherGenTarget) },
    ]) {
      assert.deepEqual(await write(w, { authorize: assert.fail, ...overrides }), refused("history-present"));
    }
    assert.equal(w.uploads().length, 0);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("a foreign bucket before authorization cannot receive an intent", async () => {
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

  test("lets exactly one of two writers racing on the same beforeDigest proceed, even across runtime generations and verdicts", async () => {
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
    const rivalTarget = coverageTargetFor(desired, { generation: otherGeneration, deployment_id: "dpl_rival42" });
    const rival = statusIntentFor(desired, {
      kind: "failed",
      flows: "checkout-office",
      run_id: "9002",
      approval_generation: "1680000000000002",
      evidence_digest: digest("4"),
    }, rivalTarget);
    const results = await Promise.all([
      write(w, { authorize }),
      write(w, { authorize, target: rivalTarget, entry: rival }),
    ]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
    assert.equal(w.uploads().length, 2);
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("name") === key));
    assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
    if (results[0].state === "created") {
      assert.deepEqual((await read(w)).entry, entry);
      assert.equal(await read(w, { target: rivalTarget }), undefined);
    } else {
      assert.deepEqual((await read(w, { target: rivalTarget })).entry, rival);
      assert.equal(await read(w), undefined);
    }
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
        bucket, name: previewStatusKey(environmentId, statusHead, otherBefore), generation: "1700000000000009",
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
      statusIntentFor(nextHead),
      statusIntentFor(otherPr),
      statusIntentFor(desired, {}, target, otherBefore),
    ];
    for (const [index, sibling] of siblings.entries()) {
      assert.equal((await write(w, { ...sibling, entry: entries[index] })).state, "created");
      assert.deepEqual((await read(w, sibling)).entry, entries[index]);
    }
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")), [
      key,
      previewStatusKey(environmentId, sha("d"), beforeDigest),
      previewStatusKey(otherPr.environment_id, statusHead, beforeDigest),
      previewStatusKey(environmentId, statusHead, otherBefore),
    ]);
    assert.deepEqual((await read(w)).entry, entry);
  });

  test("a later deployment or runtime generation on the same beforeDigest is not this intent's target, yet the key remains taken", async () => {
    const w = stored();
    for (const moved of [
      coverageTargetFor(desired, { deployment_id: "dpl_other42" }),
      coverageTargetFor(desired, { generation: otherGeneration }),
    ]) {
      assert.equal(await read(w, { target: moved }), undefined);
      // The key names only environment, head and beforeDigest, so the slot is still taken.
      assert.equal(await unused(w, { target: moved }), false);
      assert.deepEqual(
        await write(w, { target: moved, entry: statusIntentFor(desired, {}, moved), authorize: assert.fail }),
        refused("history-present")
      );
    }
  });

  test("no related record blocks or stands in for a status intent", async () => {
    const w = world();
    w.write(previewChangeKey(environmentId, statusHead), encode(changeFor(desired)));
    w.write(rolloutProgressKey(environmentId, statusHead, "image"), encode(progressFor(desired, "image")));
    w.write(deploymentRequestKey(environmentId, statusHead), encode(requestFor(desired)));
    w.write(previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest), encode(dispatchFor(desired)));
    for (const other of otherKeys) if (!w.at(other).live) w.write(other, entryBytes);
    w.write(previewStatusKey(environmentId, statusHead, otherBefore), encode(statusIntentFor(desired, {}, target, otherBefore)));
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

describe("readPreviewStatusIntent", () => {
  test("reads the sole original generation, pinned across metadata, content and listing", async () => {
    const w = stored();
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry });
    assert.deepEqual(shapes(w), ["bucket", "metadata", "media", "list versions", "list softDeleted"]);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("is undefined for a missing intent", async () => {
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
    "escaped but equal flows": new TextEncoder().encode(
      new TextDecoder().decode(entryBytes).replace('"checkout-office,payments,admin"', '"checkout-office\\u002cpayments,admin"')
    ),
    "an oversized body": encode({ ...entry, observed_at: "x".repeat(5 * 1024) }),
    "another head": encode(statusIntentFor(statusDesiredFor(42, otherHead))),
    "another PR": encode(statusIntentFor(statusDesiredFor(43))),
    "another branch": encode(statusIntentFor(statusDesiredFor(42, statusHead, "feat/other"))),
    "another deployment": encode(statusIntentFor(desired, { deployment_id: "dpl_other42" })),
    "another generation": encode(statusIntentFor(desired, { generation: otherGeneration })),
    "another before_digest": encode(statusIntentFor(desired, { before_digest: otherBefore })),
    "another schema": encode(statusIntentFor(desired, { schema: "workspace-preview-status/v2" })),
    "a dispatch intent": encode(dispatchFor(desired)),
    "a second run attempt": encode(statusIntentFor(desired, { run_attempt: "2" })),
    "passed with partial flows": encode(statusIntentFor(desired, { kind: "passed", flows: "payments,admin" })),
    "failed outside the request": encode(statusIntentFor(desired, { kind: "failed", flows: "webkit" })),
    "skipped-none with non-none request": encode(statusIntentFor(desired, { kind: "skipped-none", flows: "none" })),
    "unknown kind": encode(statusIntentFor(desired, { kind: "success" })),
    "the E2E workflow as controller": encode(statusIntentFor(desired, { e2e_workflow_id: "321" })),
    "an unsafe run ID": encode(statusIntentFor(desired, { run_id: "9007199254740993" })),
    "an uppercase history digest": encode(statusIntentFor(desired, { history_digest: digest("D") })),
    "an uppercase publication digest": encode(statusIntentFor(desired, { publication_digest: digest("D") })),
    "an uppercase evidence digest": encode(statusIntentFor(desired, { evidence_digest: digest("D") })),
    "an observation after the bucket created it": encode(statusIntentFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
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
      assert.equal(await readPreviewStatusIntent(value), undefined);
      assert.equal(await unusedPreviewStatusIntent(value), false);
    }
    assert.equal(w.calls.length, 0);
  });

  test("an intent stored for another branch of the same head is not this intent", async () => {
    const otherBranch = statusDesiredFor(42, statusHead, "feat/other");
    const w = stored(encode(statusIntentFor(otherBranch)));
    assert.equal(await read(w), undefined);
    assert.notEqual(await read(w, { desired: otherBranch }), undefined);
  });
});

describe("unusedPreviewStatusIntent", () => {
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
    assert.equal(await unused(world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } })), false);
  });
});

describe("storage keeps status intents apart from every other record", () => {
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

  test("the status intent history reports both histories, soft-deleted generations included", async () => {
    const w = world({ objects: { [key]: {
      live: { generation: "1600000000000003", bytes: entryBytes },
      noncurrent: [{ generation: "1600000000000002", bytes: entryBytes }],
      softDeleted: ["1600000000000001"],
    } } });
    assert.deepEqual(await readPreviewStatusHistory({ key, accessToken, request: w.request }), {
      stored: ["1600000000000002", "1600000000000003"],
      softDeleted: ["1600000000000001"],
    });
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("the status intent history refuses every key but exactly a status intent key, without a request", async () => {
    const w = world();
    for (const name of [
      undefined,
      42,
      `${key}.bak`,
      `preview-e2e-statuses/v1/${foreign}/${tail}`,
      "preview-e2e-statuses/v1/",
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/`,
      `preview-e2e-statuses/v1/${environmentId}/${statusHead}/${runtimeGeneration}/${beforeDigest}.json`,
      ...otherKeys,
    ]) {
      await assert.rejects(readPreviewStatusHistory({ key: name, accessToken, request: w.request }), { reason: "invalid-input" });
    }
    await assert.rejects(readPreviewStatusHistory(undefined), { reason: "invalid-input" });
    await assert.rejects(readPreviewStatusHistory({ key, accessToken: "bad token", request: w.request }), {
      reason: "invalid-input",
    });
    assert.equal(w.calls.length, 0);
  });

  test("the status intent writer reaches only canonical intents of the PR, head and beforeDigest its own key names", async () => {
    const w = world();
    let asked = false;
    const source = { request: w.request, accessToken, authorize: () => (asked = true) };
    for (const [name, bytes] of [
      ...otherKeys.map((other) => [other, entryBytes]),
      [previewStatusKey(environmentId, otherHead, beforeDigest), entryBytes],
      [previewStatusKey(environmentId, statusHead, otherBefore), entryBytes],
      [previewStatusKey(statusDesiredFor(43).environment_id, statusHead, beforeDigest), entryBytes],
      [`preview-e2e-statuses/v1/${foreign}/${tail}`, encode({ ...entry, environment_id: foreign })],
      [`preview-e2e-statuses/v0/${environmentId}/${tail}`, entryBytes],
      [key, encode(dispatchFor(desired))],
      [key, encode(requestFor(desired))],
      [key, encode(entry, 2)],
      [key, encode(statusIntentFor(desired, { head_ref: "main" }))],
      [key, encode(statusIntentFor(desired, { kind: "passed", flows: "payments" }))],
      [key, encode(statusIntentFor(desired, { kind: "failed", flows: "webkit" }))],
      [key, encode(statusIntentFor(desired, { kind: "skipped-none", flows: "none" }))],
      [key, encode(statusIntentFor(desired, { controller_sha: statusHead }))],
      [key, encode(statusIntentFor(statusDesiredFor(42, statusHead, "dependabot/npm_and_yarn/x")))],
      [key, new Uint8Array(0)],
      [key, Array.from(entryBytes)],
      [key, new Uint8Array(5 * 1024)],
      [undefined, entryBytes],
    ]) {
      assert.deepEqual(await createPreviewStatusRecord({ ...source, key: name, bytes }), refused("invalid-input"), String(name));
    }
    assert.equal(asked, false);
    assert.equal(w.calls.length, 0);
    // The storage boundary binds the PR, head and beforeDigest by key; the
    // journal also pins the live branch, deployment and runtime generation.
    const movedTarget = coverageTargetFor(desired, { deployment_id: "dpl_other42", generation: otherGeneration });
    const moved = encode(statusIntentFor(statusDesiredFor(42, statusHead, "feat/other"), {}, movedTarget));
    assert.equal((await createPreviewStatusRecord({ ...source, key, bytes: moved })).state, "created");
  });

  test("the status intent writer refuses a throwing input without a request", async () => {
    const w = world();
    const value = { key, accessToken, request: w.request, authorize: assert.fail, get bytes() { throw new Error("detail"); } };
    assert.deepEqual(await createPreviewStatusRecord(value), refused("invalid-input"));
    assert.deepEqual(await createPreviewStatusRecord(undefined), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("the status intent writer copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(entryBytes);
    const pending = createPreviewStatusRecord({ key, accessToken, request: w.request, authorize: () => true, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, entryBytes);
  });

  test("every other writer and history refuses a status intent key and status intent bytes", async () => {
    const w = world();
    assert.ok(writers.includes("createPreviewStatusRecord"));
    const dispatchKey = previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest);
    for (const name of writers.filter((writer) => writer !== "createPreviewStatusRecord")) {
      for (const [targetKey, bytes] of [[key, entryBytes], [dispatchKey, entryBytes]]) {
        assert.deepEqual(
          await storage[name]({ key: targetKey, accessToken, request: w.request, authorize: assert.fail, bytes }),
          refused("invalid-input"),
          `${name} ${targetKey}`
        );
      }
    }
    for (const name of histories) {
      if (name === "readPreviewStatusHistory") continue;
      await assert.rejects(storage[name]({ key, accessToken, request: w.request }), { reason: "invalid-input" }, name);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ordinary replacement and the unused check cannot target a status intent", async () => {
    const w = stored();
    await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", entryBytes), {
      reason: "invalid-scope",
    });
    assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    assert.equal(w.calls.length, 0);
  });
});
