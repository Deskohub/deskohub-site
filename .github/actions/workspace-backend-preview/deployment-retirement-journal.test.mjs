import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import {
  deploymentPlanKey,
  deploymentRemovalKey,
  readDeploymentPlan,
  readDeploymentRemoval,
  unusedDeploymentPlan,
  unusedDeploymentRemoval,
  writeDeploymentPlan,
  writeDeploymentRemoval,
} from "./deployment-retirement-journal.mjs";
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
import { queueRemovalKey } from "./queue-removal-record.mjs";
import {
  createDeploymentPlanRecord,
  createDeploymentRemovalRecord,
  createDrainRecord,
  createInitialRecord,
  createQueueRemovalRecord,
  createRetirementRecord,
  readDeploymentPlanHistory,
  readDeploymentRemovalHistory,
  readRetirementHistory,
  replaceStoredRecord,
  unusedRecordKey,
} from "./record-storage-write.mjs";
import { retirementKey } from "./retirement-record.mjs";
import { repositoryId } from "./target.mjs";

const desired = desiredFor();
const deploymentId = "dpl_Abc123";
const otherDeploymentId = "dpl_abc123";
const planKey = deploymentPlanKey(desired.environment_id);
const removalKey = deploymentRemovalKey(desired.environment_id, deploymentId);
const createdAt = "2026-12-16T10:11:12.529Z";
const closedAtMs = Date.parse("2026-12-16T10:11:12Z");

const commonFor = (target, schema) => ({
  schema,
  repository_id: String(repositoryId),
  pr_number: target.resources.pr_number,
  environment_id: target.environment_id,
  head_sha: target.version.head_sha,
  approval_digest: digest("1"),
  cloud_generation: "1690000000000001",
  cloud_digest: digest("2"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  closed_at: "2026-12-16T10:11:12Z",
  observed_at: "2026-12-16T10:11:12.345Z",
});

const deployments = [
  { id: "dpl_Zed", head: sha("a"), createdAt: closedAtMs - 2000, state: "READY" },
  { id: deploymentId, head: sha("b"), createdAt: closedAtMs - 1000, state: "ERROR" },
  // Equal creation: ordinal ID order, uppercase before lowercase.
  { id: otherDeploymentId, head: sha("b"), createdAt: closedAtMs - 1000, state: "CANCELED" },
  { id: "dpl_last", head: sha("a"), createdAt: closedAtMs, state: "READY" },
];

/** A canonical plan for `target`, fields in canonical order. */
const planFor = (target = desired, overrides = {}) => ({
  ...commonFor(target, "workspace-preview-deployments/v1"),
  deployments: structuredClone(deployments),
  ...overrides,
});

/** A canonical removal intent for `target` and `id`, fields in canonical order. */
const removalFor = (target = desired, id = deploymentId, overrides = {}) => ({
  ...commonFor(target, "workspace-preview-deployment-removal/v1"),
  deployment_id: id,
  plan_generation: "1700000000000001",
  plan_digest: digest("3"),
  ...overrides,
});

const plan = planFor();
const planBytes = encode(plan);
const removal = removalFor();
const removalBytes = encode(removal);

const source = (w) => ({ desired, accessToken, request: w.request });
const writePlan = (w, overrides = {}) =>
  writeDeploymentPlan({ ...source(w), entry: plan, authorize: async () => true, ...overrides });
const writeRemoval = (w, overrides = {}) =>
  writeDeploymentRemoval({ ...source(w), deploymentId, entry: removal, authorize: async () => true, ...overrides });
const readPlan = (w, overrides = {}) => readDeploymentPlan({ ...source(w), ...overrides });
const readRemoval = (w, overrides = {}) => readDeploymentRemoval({ ...source(w), deploymentId, ...overrides });
const unusedPlan = (w, overrides = {}) => unusedDeploymentPlan({ ...source(w), ...overrides });
const unusedRemoval = (w, overrides = {}) => unusedDeploymentRemoval({ ...source(w), deploymentId, ...overrides });

const refused = (reason) => ({ state: "refused", reason });

/** A bucket already holding `bytes` as the sole original generation of `key`. */
const stored = (key, bytes) => {
  const w = world();
  w.write(key, bytes);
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

const lostReply = (key) => (call, { write: store }) => {
  store(key, call.bytes);
  throw new TypeError("socket hang up");
};

describe("deployment retirement keys", () => {
  test("name one plan and one intent per exact deployment, outside every other record", () => {
    assert.equal(planKey, `preview-deployments/v1/${desired.environment_id}/plan.json`);
    assert.equal(removalKey, `preview-deployments/v1/${desired.environment_id}/${deploymentId}.json`);
    const keys = [planKey, removalKey, deploymentRemovalKey(desired.environment_id, otherDeploymentId)];
    assert.equal(new Set(keys).size, keys.length);
    for (const name of keys) {
      for (const other of [drainReceiptKey, buildRecordKey].map((keyFor) => keyFor(desired.environment_id))) {
        assert.notEqual(name, other);
      }
      // No key is a listing prefix of another.
      assert.equal(keys.filter((other) => other.startsWith(name)).length, 1);
    }
  });

  test("refuse anything but an environment ID and a deployment ID", () => {
    for (const value of [undefined, "", "wp-../x", `${desired.environment_id}/x`, 42]) {
      assert.throws(() => deploymentPlanKey(value), TypeError);
      assert.throws(() => deploymentRemovalKey(value, deploymentId), TypeError);
    }
    for (const value of [undefined, "", "plan", "dpl_", "dpl_a/b", "dpl_a.json", `dpl_${"a".repeat(65)}`, ["dpl_a"],
      { toString: () => deploymentId }]) {
      assert.throws(() => deploymentRemovalKey(desired.environment_id, value), TypeError);
    }
  });
});

describe("writeDeploymentPlan", () => {
  test("creates the first generation, authorizes once just before the upload and reads it back pinned", async () => {
    const w = world();
    const asked = [];
    const result = await writePlan(w, { authorize: async () => (asked.push(shapes(w)), true) });
    assert.deepEqual(result, { state: "created", generation: "1700000000000001" });
    assert.deepEqual(asked, [["list versions", "list softDeleted", "bucket"]]);
    assert.deepEqual(shapes(w).slice(3), [
      "POST upload", "list versions", "list softDeleted", "bucket", "metadata", "media", "list versions", "list softDeleted",
    ]);
    const [upload] = w.uploads();
    assert.equal(upload.url.searchParams.get("name"), planKey);
    assert.equal(upload.url.searchParams.get("ifGenerationMatch"), "0");
    assert.deepEqual(upload.bytes, planBytes);
    assert.deepEqual(await readPlan(w), { generation: "1700000000000001", createdAt, entry: plan });
    assert.equal(await unusedPlan(w), false);
  });

  test("stores exactly the canonical JSON in canonical order", async () => {
    const w = world();
    await writePlan(w);
    const text = new TextDecoder().decode(w.uploads()[0].bytes);
    assert.ok(text.startsWith(`{"schema":"workspace-preview-deployments/v1","repository_id":"${repositoryId}",`));
    assert.ok(text.endsWith(
      `"closed_at":"2026-12-16T10:11:12Z","observed_at":"2026-12-16T10:11:12.345Z","deployments":[` +
        `{"id":"dpl_Zed","head":"${sha("a")}","createdAt":${closedAtMs - 2000},"state":"READY"},` +
        `{"id":"dpl_Abc123","head":"${sha("b")}","createdAt":${closedAtMs - 1000},"state":"ERROR"},` +
        `{"id":"dpl_abc123","head":"${sha("b")}","createdAt":${closedAtMs - 1000},"state":"CANCELED"},` +
        `{"id":"dpl_last","head":"${sha("a")}","createdAt":${closedAtMs},"state":"READY"}]}`
    ));
  });

  test("pins an empty plan and a full plan within the record bound", async () => {
    const empty = planFor(desired, { deployments: [] });
    const w = world();
    assert.equal((await writePlan(w, { entry: empty })).state, "created");
    assert.deepEqual((await readPlan(w)).entry, empty);

    const full = planFor(desired, {
      deployments: Array.from({ length: 100 }, (_, index) => ({
        id: `dpl_${String(index).padStart(64, "x")}`,
        head: sha("f"),
        createdAt: closedAtMs - 100 + index,
        state: "CANCELED",
      })),
    });
    assert.ok(encode(full).byteLength <= 32 * 1024);
    const other = world();
    assert.equal((await writePlan(other, { entry: full })).state, "created");
    assert.deepEqual((await readPlan(other)).entry, full);
  });

  test("refuses non-canonical, unbound or malformed input without a request or authorization", async () => {
    const at = (index, overrides) =>
      planFor(desired, { deployments: deployments.map((item, i) => (i === index ? { ...item, ...overrides } : item)) });
    const withHole = structuredClone(deployments);
    delete withHole[1];
    const withExtraIndex = structuredClone(deployments);
    withExtraIndex.extra = "x";
    // As many own keys as a dense array, but one is not an index.
    const holeAndExtra = structuredClone(deployments);
    delete holeAndExtra[1];
    holeAndExtra.extra = deployments[1];
    const withGetterItem = structuredClone(deployments);
    Object.defineProperty(withGetterItem, 0, { enumerable: true, get: () => deployments[0] });
    const hiddenItem = structuredClone(deployments);
    Object.defineProperty(hiddenItem, 0, { enumerable: false, value: deployments[0] });
    const subclassed = Object.setPrototypeOf(structuredClone(deployments), class extends Array {}.prototype);
    const itemGetter = { ...deployments[0] };
    Object.defineProperty(itemGetter, "state", { enumerable: true, get: () => "READY" });
    const shared = [
      ["schema", "workspace-preview-deployment-removal/v1"], ["repository_id", "1"], ["pr_number", "43"],
      ["pr_number", 42], ["environment_id", desiredFor(43).environment_id], ["head_sha", sha("b")],
      ["head_sha", { toString: () => sha("a") }], ["approval_digest", digest("A")],
      ["cloud_generation", "0"], ["cloud_generation", "01"], ["cloud_generation", 1690000000000001],
      ["cloud_generation", ["1690000000000001"]], ["approval_digest", { toString: () => digest("1") }],
      ["cloud_digest", `sha256:${digest("2")}`], ["workflow_id", "0"], ["run_id", "1.5"], ["run_attempt", "2"],
      ["controller_sha", "main"], ["closed_at", "2026-12-16T10:11:12.000Z"], ["closed_at", "2026-12-16T10:11:13Z"],
      ["observed_at", "2026-12-16T10:11:12Z"], ["observed_at", "2026-12-16T10:11:11.999Z"],
      ].map(([field, value]) => ({ [field]: value }));
    const cases = [
      ...shared.map((overrides) => planFor(desired, overrides)),
      at(0, { id: "dpl_" }), at(0, { id: "https://x.vercel.app" }), at(0, { id: 1 }),
      at(0, { head: sha("A") }), at(0, { head: "a".repeat(39) }), at(0, { head: { toString: () => sha("a") } }),
      at(0, { createdAt: 0 }), at(0, { createdAt: -1 }), at(0, { createdAt: 1.5 }), at(0, { createdAt: "1" }),
      at(0, { createdAt: 2 ** 53 }), at(3, { createdAt: closedAtMs + 1 }),
      at(0, { state: "BUILDING" }), at(0, { state: "ready" }), at(0, { url: "https://x.vercel.app" }),
      planFor(desired, { deployments: [deployments[0], { state: "READY", ...deployments[1] }] }),
      planFor(desired, { deployments: [deployments[1], deployments[0]] }),
      planFor(desired, { deployments: [deployments[2], deployments[1]] }),
      planFor(desired, { deployments: [deployments[0], deployments[0]] }),
      planFor(desired, { deployments: [deployments[1], { ...deployments[3], id: deploymentId }] }),
      planFor(desired, {
        deployments: Array.from({ length: 101 }, (_, index) => ({ ...deployments[0], id: `dpl_${index}`, createdAt: 1 + index })),
      }),
      planFor(desired, { deployments: withHole }),
      planFor(desired, { deployments: withExtraIndex }),
      planFor(desired, { deployments: holeAndExtra }),
      planFor(desired, { deployments: withGetterItem }),
      planFor(desired, { deployments: hiddenItem }),
      planFor(desired, { deployments: subclassed }),
      planFor(desired, { deployments: [itemGetter] }),
      planFor(desired, { deployments: [Object.assign(Object.create(null), deployments[0])] }),
      planFor(desired, { deployments: [{ ...deployments[0], [Symbol("x")]: 1 }] }),
      planFor(desired, { deployments: { 0: deployments[0], length: 1 } }),
      planFor(desired, { deployments: undefined }),
      Object.fromEntries(Object.entries(plan).reverse()),
      { ...plan, extra: "x" },
      removal,
      receiptFor(desired),
      planFor(desiredFor(43)),
      JSON.stringify(plan),
      null,
    ];
    for (const entry of cases) {
      const w = world();
      assert.deepEqual(await writePlan(w, { entry, authorize: assert.fail }), refused("invalid-input"));
      assert.equal(w.calls.length, 0);
    }
    for (const overrides of [
      { desired: desiredFor(42, sha("b")) }, { desired: undefined }, { accessToken: "bad token\n" },
      { request: "fetch" }, { authorize: true },
    ]) {
      const w = world();
      assert.deepEqual(await writePlan(w, { authorize: assert.fail, ...overrides }), refused("invalid-input"));
      assert.equal(w.calls.length, 0);
    }
    for (const input of [undefined, null, "input", [plan]]) {
      assert.deepEqual(await writeDeploymentPlan(input), refused("invalid-input"));
    }
    const proxy = new Proxy(structuredClone(deployments), { ownKeys: () => { throw new Error("detail"); } });
    const w = world();
    assert.deepEqual(await writePlan(w, { entry: planFor(desired, { deployments: proxy }), authorize: assert.fail }),
      refused("invalid-input"));
    assert.deepEqual(await writeDeploymentPlan({ ...source(w), entry: plan, authorize: assert.fail,
      get desired() { throw new Error("detail"); } }), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("copies desired, entry and every deployment before the first await", async () => {
    const w = world();
    const mutableDesired = structuredClone(desired);
    const entry = planFor();
    const pending = writeDeploymentPlan({ desired: mutableDesired, accessToken, request: w.request, entry,
      authorize: async () => true });
    entry.deployments[0].state = "ERROR";
    entry.deployments.push({ ...deployments[3], id: "dpl_more" });
    entry.run_id = "1";
    mutableDesired.resources.pr_number = "43";
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, planBytes);
    assert.equal(w.uploads()[0].url.searchParams.get("name"), planKey);
  });

  for (const [name, history] of [
    ["a live plan", { live: { generation: "1600000000000001", bytes: planBytes } }],
    ["a replaced noncurrent plan", { noncurrent: [{ generation: "1600000000000001", bytes: planBytes }] }],
    ["a soft-deleted plan", { softDeleted: ["1600000000000001"] }],
  ]) {
    test(`keeps the single plan: refuses beside ${name} without authorization or upload`, async () => {
      const w = world({ objects: { [planKey]: history } });
      assert.deepEqual(await writePlan(w, { authorize: assert.fail }), refused("history-present"));
      assert.equal(w.uploads().length, 0);
    });
  }

  test("a plan of an older head still holds the key", async () => {
    const w = stored(planKey, encode(planFor(desiredFor(42, sha("b")))));
    assert.equal(await readPlan(w), undefined);
    assert.deepEqual(await writePlan(w, { authorize: assert.fail }), refused("history-present"));
  });

  test("a lost reply is never replayed and leaves a plan cleanup can still read", async () => {
    const w = world({ hooks: { upload: lostReply(planKey) } });
    let asked = 0;
    assert.deepEqual(await writePlan(w, { authorize: async () => ++asked > 0 }), refused("write-unconfirmed"));
    assert.equal(asked, 1);
    assert.equal(w.uploads().length, 1);
    assert.deepEqual(await readPlan(w), { generation: "1700000000000001", createdAt, entry: plan });
    assert.deepEqual(await writePlan(w), refused("history-present"));
    assert.equal(w.uploads().length, 1);
  });

  test("a bucket outside the sandbox project or a soft delete after the upload is never confirmed", async () => {
    const foreign = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    assert.deepEqual(await writePlan(foreign, { authorize: assert.fail }), refused("unverified"));
    assert.equal(foreign.uploads().length, 0);
    const deleted = world({ hooks: { afterUpload: ({ at }) => at(planKey).softDeleted.push("1600000000000001") } });
    assert.deepEqual(await writePlan(deleted), refused("write-unconfirmed"));
  });

  test("never returns provider data or credentials", async () => {
    for (const hooks of [
      { upload: () => json(503, { error: { message: `provider detail ${accessToken}` } }) },
      { list: () => json(500, { error: { message: `provider detail ${accessToken}` } }) },
    ]) {
      const result = await writePlan(world({ hooks }));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
      assert.doesNotMatch(JSON.stringify(result), /provider|stub-access-token/);
    }
  });
});

describe("writeDeploymentRemoval", () => {
  test("creates one write-once intent per exact deployment ID", async () => {
    const w = world();
    assert.deepEqual(await writeRemoval(w), { state: "created", generation: "1700000000000001" });
    assert.deepEqual(w.uploads()[0].bytes, removalBytes);
    assert.ok(new TextDecoder().decode(removalBytes).endsWith(
      `"observed_at":"2026-12-16T10:11:12.345Z","deployment_id":"${deploymentId}",` +
        `"plan_generation":"1700000000000001","plan_digest":"${digest("3")}"}`
    ));
    assert.deepEqual(await readRemoval(w), { generation: "1700000000000001", createdAt, entry: removal });
    // IDs differing only by case are separate deployments.
    assert.equal(await readRemoval(w, { deploymentId: otherDeploymentId }), undefined);
    assert.equal(await unusedRemoval(w, { deploymentId: otherDeploymentId }), true);
    assert.equal(await unusedPlan(w), true);
    assert.deepEqual(await writeRemoval(w, { authorize: assert.fail }), refused("history-present"));
    const other = removalFor(desired, otherDeploymentId);
    assert.equal((await writeRemoval(w, { deploymentId: otherDeploymentId, entry: other })).state, "created");
    assert.deepEqual(w.uploads().map(({ url }) => url.searchParams.get("name")),
      [removalKey, deploymentRemovalKey(desired.environment_id, otherDeploymentId)]);
  });

  test("refuses another kind, a mismatched deployment or malformed input without a request", async () => {
    const cases = [
      { entry: plan },
      { entry: receiptFor(desired) },
      { entry: removalFor(desired, otherDeploymentId) },
      { entry: removalFor(desiredFor(43)) },
      { entry: removalFor(desired, deploymentId, { schema: "workspace-preview-deployments/v1" }) },
      { entry: removalFor(desired, deploymentId, { plan_generation: "0" }) },
      { entry: removalFor(desired, deploymentId, { plan_generation: 1 }) },
      { entry: removalFor(desired, deploymentId, { plan_digest: digest("G") }) },
      { entry: removalFor(desired, deploymentId, { cloud_generation: "-1" }) },
      { entry: removalFor(desired, deploymentId, { run_attempt: "2" }) },
      { entry: removalFor(desired, deploymentId, { url: "https://x.vercel.app" }) },
      { entry: { ...removal, deployments: [] } },
      { deploymentId: otherDeploymentId },
      { deploymentId: "plan" },
      { deploymentId: undefined },
      { deploymentId: { toString: () => deploymentId } },
      { desired: desiredFor(42, sha("b")) },
    ];
    for (const overrides of cases) {
      const w = world();
      assert.deepEqual(await writeRemoval(w, { authorize: assert.fail, ...overrides }), refused("invalid-input"));
      assert.equal(w.calls.length, 0);
    }
    const w = world();
    assert.deepEqual(await writeDeploymentPlan({ ...source(w), entry: removal, authorize: assert.fail }),
      refused("invalid-input"));
    assert.equal(w.calls.length, 0);
  });

  test("a lost reply is never replayed and a soft-deleted intent keeps the ID used", async () => {
    const w = world({ hooks: { upload: lostReply(removalKey) } });
    assert.deepEqual(await writeRemoval(w), refused("write-unconfirmed"));
    assert.deepEqual((await readRemoval(w)).entry, removal);
    assert.equal(w.uploads().length, 1);

    const deleted = world({ objects: { [removalKey]: { softDeleted: ["1600000000000001"] } } });
    assert.equal(await readRemoval(deleted), undefined);
    assert.equal(await unusedRemoval(deleted), false);
    assert.deepEqual(await writeRemoval(deleted, { authorize: assert.fail }), refused("history-present"));
  });

  test("lets exactly one of two concurrent writers create the intent", async () => {
    const w = world();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let waiting = 0;
    const authorize = async () => {
      if (++waiting === 2) release();
      await gate;
      return true;
    };
    const rival = removalFor(desired, deploymentId, { plan_digest: digest("4") });
    const results = await Promise.all([writeRemoval(w, { authorize }), writeRemoval(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.ok(results.some((result) => result.reason === "write-conflict"));
    assert.deepEqual((await readRemoval(w)).entry, results[0].state === "created" ? removal : rival);
  });
});

describe("reading deployment retirement records", () => {
  for (const [name, key, bytes, read] of [
    ["a plan for an older head", planKey, encode(planFor(desired, { head_sha: sha("b") })), readPlan],
    ["a plan of another PR", planKey, encode(planFor(desiredFor(43))), readPlan],
    ["indented plan JSON", planKey, encode(plan, 1), readPlan],
    ["a plan with a fractional creation time", planKey,
      new TextEncoder().encode(new TextDecoder().decode(planBytes).replace(`${closedAtMs - 2000}`, `${closedAtMs - 2000}.0`)),
      readPlan],
    ["a plan with an exponent creation time", planKey,
      new TextEncoder().encode(new TextDecoder().decode(planBytes).replace(`${closedAtMs}`, "1.765879872e12")), readPlan],
    ["unordered planned deployments", planKey, encode(planFor(desired, { deployments: [...deployments].reverse() })),
      readPlan],
    ["an oversized plan", planKey, encode({ ...plan, observed_at: "x".repeat(33 * 1024) }), readPlan],
    ["an intent at the plan key", planKey, removalBytes, readPlan],
    ["a plan at an intent key", removalKey, planBytes, readRemoval],
    ["an intent naming another deployment", removalKey, encode(removalFor(desired, otherDeploymentId)), readRemoval],
    ["an intent for an older head", removalKey, encode(removalFor(desiredFor(42, sha("b")))), readRemoval],
    ["a byte order mark", removalKey, new Uint8Array([0xef, 0xbb, 0xbf, ...removalBytes]), readRemoval],
  ]) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(key, bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  for (const [name, mutate] of Object.entries({
    "a replaced generation": (w, key, bytes) => w.write(key, bytes),
    "a soft-deleted generation": (w, key) => w.at(key).softDeleted.push("1600000000000001"),
    "another object under the prefix": (w, key, bytes) => w.write(`${key}.bak`, bytes),
  })) {
    test(`is undefined beside ${name}`, async () => {
      for (const [key, bytes, read] of [[planKey, planBytes, readPlan], [removalKey, removalBytes, readRemoval]]) {
        const w = stored(key, bytes);
        mutate(w, key, bytes);
        assert.equal(await read(w), undefined);
      }
    });
  }

  test("is undefined or false for bad input, without a request", async () => {
    const w = stored(planKey, planBytes);
    for (const overrides of [{ desired: undefined }, { accessToken: 42 }, { request: undefined }]) {
      assert.equal(await readPlan(w, overrides), undefined);
      assert.equal(await unusedPlan(w, overrides), false);
      assert.equal(await readRemoval(w, overrides), undefined);
      assert.equal(await unusedRemoval(w, overrides), false);
    }
    for (const id of [undefined, "plan", `${deploymentId}/x`]) {
      assert.equal(await readRemoval(w, { deploymentId: id }), undefined);
      assert.equal(await unusedRemoval(w, { deploymentId: id }), false);
    }
    for (const input of [undefined, null, "input"]) {
      assert.equal(await readDeploymentPlan(input), undefined);
      assert.equal(await unusedDeploymentRemoval(input), false);
    }
    assert.equal(w.calls.length, 0);
  });

  test("returns a fresh copy each time", async () => {
    const w = stored(planKey, planBytes);
    (await readPlan(w)).entry.deployments[0].state = "ERROR";
    assert.deepEqual((await readPlan(w)).entry, plan);
  });
});

describe("storage keeps deployment records apart from every other record", () => {
  const foreign = "wp-000000-42";
  const retirement = retirementKey(desired.environment_id, "image-repository", "intent");

  test("each writer reaches only canonical records of its own kind at their own key", async () => {
    const w = world();
    const direct = { request: w.request, accessToken, authorize: assert.fail };
    for (const [create, key, bytes] of [
      [createDeploymentPlanRecord, planKey, removalBytes],
      [createDeploymentPlanRecord, removalKey, planBytes],
      [createDeploymentPlanRecord, planKey, encode(plan, 1)],
      [createDeploymentPlanRecord, `preview-deployments/v1/${foreign}/plan.json`, encode({ ...plan, environment_id: foreign })],
      [createDeploymentPlanRecord, `preview-deployments/v0/${desired.environment_id}/plan.json`, planBytes],
      [createDeploymentPlanRecord, deploymentPlanKey(desiredFor(43).environment_id), planBytes],
      [createDeploymentPlanRecord, drainReceiptKey(desired.environment_id), planBytes],
      [createDeploymentRemovalRecord, removalKey, planBytes],
      [createDeploymentRemovalRecord, planKey, removalBytes],
      [createDeploymentRemovalRecord, deploymentRemovalKey(desired.environment_id, otherDeploymentId), removalBytes],
      [createDeploymentRemovalRecord, `${removalKey}/x`, removalBytes],
      [createDeploymentRemovalRecord, removalKey, new Uint8Array(5 * 1024)],
      [createDeploymentRemovalRecord, undefined, removalBytes],
      [createDrainRecord, planKey, planBytes],
      [createQueueRemovalRecord, removalKey, removalBytes],
      [createRetirementRecord, planKey, planBytes],
      [createInitialRecord, planKey, planBytes],
      [createInitialRecord, removalKey, removalBytes],
      [createDeploymentRemovalRecord, retirement, removalBytes],
      [createDeploymentPlanRecord, queueRemovalKey(desired.environment_id, "workspace-paid-fulfillment"), planBytes],
      [createDeploymentPlanRecord, buildRecordKey(desired.environment_id), planBytes],
      [createDeploymentPlanRecord, approvalRecordKey, planBytes],
    ]) {
      assert.deepEqual(await create({ ...direct, key, bytes }), refused("invalid-input"));
    }
    assert.equal(w.calls.length, 0);
    // Any head of the PR may be stored; the domain module pins the approved one.
    const olderHead = encode(planFor(desired, { head_sha: sha("b") }));
    assert.equal((await createDeploymentPlanRecord({ ...direct, authorize: () => true, key: planKey, bytes: olderHead })).state,
      "created");
  });

  test("histories, ordinary creation and replacement never reach another kind", async () => {
    const w = world();
    for (const [readHistory, key] of [
      [readDeploymentPlanHistory, removalKey],
      [readDeploymentPlanHistory, `${planKey}.bak`],
      [readDeploymentRemovalHistory, planKey],
      [readDeploymentRemovalHistory, retirement],
      [readRetirementHistory, planKey],
    ]) {
      await assert.rejects(readHistory({ key, accessToken, request: w.request }), { reason: "invalid-input" });
    }
    for (const key of [planKey, removalKey]) {
      await assert.rejects(replaceStoredRecord(w.request, accessToken, { bucket, key }, "1700000000000001", planBytes), {
        reason: "invalid-scope",
      });
      assert.equal(await unusedRecordKey({ key, accessToken, request: w.request }), false);
    }
    assert.equal(w.calls.length, 0);
  });
});
