import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approvalRecordKey } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";
import {
  accessToken,
  bucket,
  digest,
  encode,
  json,
  listBase,
  sha,
  storageBase,
  world,
} from "./drain-receipt.test-utils.mjs";
import { previewDispatchKey } from "./preview-dispatch-journal.mjs";
import { dispatchFor } from "./preview-dispatch-journal.test-utils.mjs";
import {
  previewStatusKey,
  previewStatusReceiptKey,
  readPreviewStatusLedger,
} from "./preview-status-journal.mjs";
import { historyDigest, runtimeGeneration } from "./preview-status-journal.test-utils.mjs";
import {
  beforeDigest,
  coverageTargetFor,
  numberedDigest,
  publicStatusFor,
  statusDesiredFor,
  statusHead,
  statusIntentFor,
  statusReceiptFor,
} from "./preview-status-receipt.test-utils.mjs";
import {
  previewStatusReceiptVersions,
  previewStatusVersions,
} from "./record-storage-history.mjs";

const desired = statusDesiredFor();
const target = coverageTargetFor(desired);
const environmentId = desired.environment_id;
const otherHead = sha("a");
const otherGeneration = digest("f");
const defaultCreatedAt = "2026-12-16T10:11:12.529Z";
const intentPrefix = `preview-e2e-statuses/v1/${environmentId}/${statusHead}/`;
const receiptPrefix = `preview-e2e-status-receipts/v1/${environmentId}/${statusHead}/`;

const readLedger = (w, overrides = {}) =>
  readPreviewStatusLedger({ desired, target, accessToken, request: w.request, ...overrides });

/** Writes an intent (and optional receipt) into `w` and returns the expected ledger record. */
const seedPair = (
  w,
  {
    before = beforeDigest,
    intentOverrides = {},
    receiptOverrides,
    paired = true,
    statusOverrides = {},
    createdAt = defaultCreatedAt,
    receiptCreatedAt = createdAt,
    times,
  } = {},
) => {
  const intentKey = previewStatusKey(environmentId, statusHead, before);
  const intentEntry = statusIntentFor(desired, intentOverrides, target, before);
  const intentGen = w.write(intentKey, encode(intentEntry));
  times?.set(intentKey, createdAt);
  const intent = { generation: intentGen, createdAt, entry: intentEntry };
  if (!paired) return { intent, receipt: undefined };
  const receiptKey = previewStatusReceiptKey(environmentId, statusHead, before);
  const receiptEntry = statusReceiptFor(desired, receiptOverrides ?? {}, {
    target,
    before,
    intent: intentEntry,
    intentGen,
    status: publicStatusFor(statusOverrides),
  });
  const receiptGen = w.write(receiptKey, encode(receiptEntry));
  times?.set(receiptKey, receiptCreatedAt);
  const receipt = { generation: receiptGen, createdAt: receiptCreatedAt, entry: receiptEntry };
  return { intent, receipt };
};

const timedWorld = (times = new Map(), extraHooks = {}) =>
  world({
    hooks: {
      metadata(call, entryState, api) {
        const replaced = extraHooks.metadata?.(call, entryState, api);
        if (replaced) return replaced;
        const name = decodeURIComponent(call.url.pathname.split("/o/")[1]);
        if (entryState.live && times.has(name)) {
          return json(200, {
            bucket,
            name,
            generation: entryState.live.generation,
            timeCreated: times.get(name),
          });
        }
      },
      ...Object.fromEntries(Object.entries(extraHooks).filter(([k]) => k !== "metadata")),
    },
  });

describe("readPreviewStatusLedger", () => {
  test("returns [] for an empty ledger after verifying the bucket and listing both canonical prefixes twice with reads only", async () => {
    const w = world();
    assert.deepEqual(await readLedger(w), []);
    assert.equal(w.uploads().length, 0);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
    const listCalls = w.calls.filter(({ url }) => `${url.origin}${url.pathname}` === listBase);
    assert.deepEqual(
      listCalls.map(({ url }) => [
        url.searchParams.get("prefix"),
        url.searchParams.has("versions") ? "versions" : "softDeleted",
        url.searchParams.get("maxResults"),
        url.searchParams.get("projection"),
        url.searchParams.get("fields"),
      ]),
      [
        [intentPrefix, "versions", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [intentPrefix, "softDeleted", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [receiptPrefix, "versions", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [receiptPrefix, "softDeleted", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [intentPrefix, "versions", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [intentPrefix, "softDeleted", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [receiptPrefix, "versions", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
        [receiptPrefix, "softDeleted", "100", "noAcl", "items(bucket,name,generation),nextPageToken"],
      ],
    );
    assert.ok(w.calls.some(({ url }) => `${url.origin}${url.pathname}` === storageBase));
  });

  test("returns paired and unpaired intents in canonical lexicographic before_digest order with original structures", async () => {
    const w = world();
    // Insert out of lexicographic order.
    const dHigh = digest("e");
    const dMid = digest("7");
    const dLow = digest("1");
    const high = seedPair(w, { before: dHigh, paired: false });
    const low = seedPair(w, { before: dLow, statusOverrides: { id: "5000000001" } });
    const mid = seedPair(w, { before: dMid, statusOverrides: { id: "5000000002" } });
    const ledger = await readLedger(w);
    assert.deepEqual(ledger, [low, mid, high]);
    assert.equal(ledger[2].receipt, undefined);
    assert.ok(Object.hasOwn(ledger[2], "receipt"));
    assert.equal(w.uploads().length, 0);
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
  });

  test("does not order GCS generation numbers across intent and receipt keys", async () => {
    const times = new Map();
    const w = timedWorld(times);
    const intentKey = previewStatusKey(environmentId, statusHead, beforeDigest);
    const receiptKey = previewStatusReceiptKey(environmentId, statusHead, beforeDigest);
    const intentEntry = statusIntentFor(desired, { observed_at: "2026-12-16T10:11:12.100Z" });
    const receiptEntry = statusReceiptFor(
      desired,
      { observed_at: "2026-12-16T10:11:12.600Z" },
      { intent: intentEntry, intentGen: "1800000000000009" },
    );
    // Receipt generation is numerically smaller than intent generation.
    w.at(intentKey).live = { generation: "1800000000000009", bytes: encode(intentEntry) };
    w.at(receiptKey).live = { generation: "1600000000000001", bytes: encode(receiptEntry) };
    times.set(intentKey, "2026-12-16T10:11:12.500Z");
    times.set(receiptKey, "2026-12-16T10:11:12.700Z");
    const ledger = await readLedger(w);
    assert.deepEqual(ledger, [
      {
        intent: { generation: "1800000000000009", createdAt: "2026-12-16T10:11:12.500Z", entry: intentEntry },
        receipt: { generation: "1600000000000001", createdAt: "2026-12-16T10:11:12.700Z", entry: receiptEntry },
      },
    ]);
  });

  test("ignores intents and receipts of other PRs, other heads and unrelated record kinds", async () => {
    const w = world();
    const otherPr = statusDesiredFor(43);
    const otherHeadDesired = statusDesiredFor(42, otherHead);
    // Other PR, other head, and unrelated records (including soft-deleted/damaged ones elsewhere).
    w.write(previewStatusKey(otherPr.environment_id, statusHead, beforeDigest), encode(statusIntentFor(otherPr)));
    w.write(previewStatusReceiptKey(otherPr.environment_id, statusHead, beforeDigest), encode(statusReceiptFor(otherPr)));
    w.write(previewStatusKey(environmentId, otherHead, beforeDigest), encode(statusIntentFor(otherHeadDesired)));
    w.write(previewStatusReceiptKey(environmentId, otherHead, beforeDigest), encode(statusReceiptFor(otherHeadDesired)));
    w.at(previewStatusKey(environmentId, otherHead, digest("2"))).softDeleted.push("1600000000000001");
    w.write(approvalRecordKey, encode({ other: true }));
    w.write(buildRecordKey(environmentId), encode({ other: true }));
    w.write(previewDispatchKey(environmentId, statusHead, runtimeGeneration, historyDigest), encode(dispatchFor(desired)));
    assert.deepEqual(await readLedger(w), []);

    const pair = seedPair(w);
    assert.deepEqual(await readLedger(w), [pair]);
  });

  test("accepts 99 intents and refuses 100 intents or 100 receipts", async () => {
    const w = world();
    const expected = [];
    for (let i = 0; i < 99; i++) {
      expected.push(seedPair(w, { before: numberedDigest(i), paired: false }));
    }
    const ledger = await readLedger(w);
    assert.equal(ledger?.length, 99);
    assert.deepEqual(ledger, expected);

    // Adding the 100th intent hits maxResults=100 and refuses.
    seedPair(w, { before: numberedDigest(99), paired: false });
    assert.equal(await readLedger(w), undefined);

    // 100 items on the receipt prefix alone also refuses.
    const items = Array.from({ length: 100 }, (_, i) => ({
      bucket,
      name: previewStatusReceiptKey(environmentId, statusHead, numberedDigest(i)),
      generation: String(1700000000000001n + BigInt(i)),
    }));
    const wReceiptFull = world({
      hooks: {
        list: (flag, call) =>
          flag === "versions" && call.url.searchParams.get("prefix") === receiptPrefix
            ? json(200, { items })
            : undefined,
      },
    });
    assert.equal(await readLedger(wReceiptFull), undefined);
  });

  test("accepts a listing body up to 128 KiB and refuses one byte larger on either prefix", async () => {
    const prefixJson = '{"items":[]';
    const exact = `${prefixJson}${" ".repeat(128 * 1024 - prefixJson.length - 1)}}`;
    const oversized = `${prefixJson}${" ".repeat(128 * 1024 - prefixJson.length)}}`;
    assert.equal(Buffer.byteLength(exact), 128 * 1024);
    assert.equal(Buffer.byteLength(oversized), 128 * 1024 + 1);
    for (const targetPrefix of [intentPrefix, receiptPrefix]) {
      for (const targetFlag of ["versions", "softDeleted"]) {
        const wOk = world({
          hooks: {
            list: (flag, call) =>
              flag === targetFlag && call.url.searchParams.get("prefix") === targetPrefix
                ? json(200, exact)
                : undefined,
          },
        });
        assert.deepEqual(await readLedger(wOk), [], `${targetPrefix} ${targetFlag} exact`);
        const wTooLarge = world({
          hooks: {
            list: (flag, call) =>
              flag === targetFlag && call.url.searchParams.get("prefix") === targetPrefix
                ? json(200, oversized)
                : undefined,
          },
        });
        assert.equal(await readLedger(wTooLarge), undefined, `${targetPrefix} ${targetFlag} oversized`);
      }
    }
  });

  test("refuses paginated, malformed or foreign listing responses on either prefix and either pass", async () => {
    const badBodies = [
      { nextPageToken: "page-2" },
      { items: [], nextPageToken: "" },
      { items: [], prefixes: ["x/"] },
      { items: {} },
      { items: [{ bucket: "other-bucket", name: previewStatusKey(environmentId, statusHead, beforeDigest), generation: "1" }] },
      { items: [{ bucket, name: approvalRecordKey, generation: "1" }] },
      { items: [{ bucket, name: `${intentPrefix}${beforeDigest}.json`, generation: "0" }] },
      { items: [{ bucket, name: `${intentPrefix}${beforeDigest}.json`, generation: "1", extra: "x" }] },
    ];
    for (const targetPrefix of [intentPrefix, receiptPrefix]) {
      for (const targetFlag of ["versions", "softDeleted"]) {
        for (const body of badBodies) {
          const w = world({
            hooks: {
              list: (flag, call) =>
                flag === targetFlag && call.url.searchParams.get("prefix") === targetPrefix
                  ? json(200, body)
                  : undefined,
            },
          });
          assert.equal(await readLedger(w), undefined, `${targetPrefix} ${targetFlag} ${JSON.stringify(body)}`);
        }
      }
    }
    // Paginated only on the stability reread.
    let intentListCount = 0;
    const wSecondPass = world({
      hooks: {
        list: (flag, call) => {
          if (flag === "versions" && call.url.searchParams.get("prefix") === intentPrefix) {
            intentListCount++;
            if (intentListCount === 2) return json(200, { nextPageToken: "page-2" });
          }
        },
      },
    });
    assert.equal(await readLedger(wSecondPass), undefined);
  });

  test("refuses any soft-deleted, noncurrent, duplicate or malformed object under either prefix", async () => {
    // Soft-deleted intent on an otherwise empty ledger.
    {
      const w = world();
      w.at(previewStatusKey(environmentId, statusHead, beforeDigest)).softDeleted.push("1600000000000001");
      assert.equal(await readLedger(w), undefined);
    }
    // Soft-deleted receipt on an otherwise empty ledger.
    {
      const w = world();
      w.at(previewStatusReceiptKey(environmentId, statusHead, beforeDigest)).softDeleted.push("1600000000000001");
      assert.equal(await readLedger(w), undefined);
    }
    // Soft-deleted receipt beside a valid paired intent.
    {
      const w = world();
      seedPair(w);
      w.at(previewStatusReceiptKey(environmentId, statusHead, digest("2"))).softDeleted.push("1600000000000001");
      assert.equal(await readLedger(w), undefined);
    }
    // Replaced / noncurrent intent generation.
    {
      const w = world();
      seedPair(w, { paired: false });
      w.write(previewStatusKey(environmentId, statusHead, beforeDigest), encode(statusIntentFor(desired)));
      assert.equal(await readLedger(w), undefined);
    }
    // Replaced / noncurrent receipt generation.
    {
      const w = world();
      seedPair(w);
      const receiptKey = previewStatusReceiptKey(environmentId, statusHead, beforeDigest);
      w.write(receiptKey, w.at(receiptKey).live.bytes);
      assert.equal(await readLedger(w), undefined);
    }
    // Foreign/malformed names under either prefix.
    for (const badName of [
      `${intentPrefix}README.txt`,
      `${intentPrefix}${beforeDigest}.json.bak`,
      `${intentPrefix}${digest("A")}.json`,
      `${intentPrefix}${beforeDigest}/nested.json`,
      `${receiptPrefix}README.txt`,
      `${receiptPrefix}${beforeDigest}.json.bak`,
      `${receiptPrefix}${digest("A")}.json`,
    ]) {
      const w = world();
      w.write(badName, encode({ foreign: true }));
      assert.equal(await readLedger(w), undefined, badName);
    }
  });

  test("refuses orphan receipts", async () => {
    const w = world();
    w.write(previewStatusReceiptKey(environmentId, statusHead, beforeDigest), encode(statusReceiptFor(desired)));
    assert.equal(await readLedger(w), undefined);

    // Orphan receipt alongside another valid paired intent.
    const w2 = world();
    seedPair(w2, { before: digest("1") });
    w2.write(
      previewStatusReceiptKey(environmentId, statusHead, digest("2")),
      encode(statusReceiptFor(desired, {}, { before: digest("2"), status: publicStatusFor({ id: "5000000002" }) })),
    );
    assert.equal(await readLedger(w2), undefined);
  });

  test("refuses receipts that mismatch their intent by generation, entry digest, target or key", async () => {
    // Mismatched intent_generation.
    {
      const w = world();
      seedPair(w, { receiptOverrides: { intent_generation: "1700000000000099" } });
      assert.equal(await readLedger(w), undefined);
    }
    // Mismatched intent_digest.
    {
      const w = world();
      seedPair(w, { receiptOverrides: { intent_digest: digest("a") } });
      assert.equal(await readLedger(w), undefined);
    }
    // Intent stored for another deployment_id or runtime generation on this env/head.
    for (const moved of [
      coverageTargetFor(desired, { deployment_id: "dpl_other42" }),
      coverageTargetFor(desired, { generation: otherGeneration }),
    ]) {
      const w = world();
      w.write(
        previewStatusKey(environmentId, statusHead, beforeDigest),
        encode(statusIntentFor(desired, {}, moved, beforeDigest)),
      );
      assert.equal(await readLedger(w), undefined);
    }
    // Intent stored for another head_ref on this env/head.
    {
      const w = world();
      const otherBranch = statusDesiredFor(42, statusHead, "feat/other");
      w.write(
        previewStatusKey(environmentId, statusHead, beforeDigest),
        encode(statusIntentFor(otherBranch, {}, target, beforeDigest)),
      );
      assert.equal(await readLedger(w), undefined);
    }
    // Receipt stored for another deployment_id, generation or branch while intent matches target.
    for (const badReceipt of [
      statusReceiptFor(desired, { deployment_id: "dpl_other42" }),
      statusReceiptFor(desired, { generation: otherGeneration }),
      statusReceiptFor(statusDesiredFor(42, statusHead, "feat/other")),
    ]) {
      const w = world();
      const { intent } = seedPair(w, { paired: false });
      w.write(
        previewStatusReceiptKey(environmentId, statusHead, beforeDigest),
        encode({ ...badReceipt, intent_generation: intent.generation }),
      );
      assert.equal(await readLedger(w), undefined);
    }
    // Non-canonical (indented) intent or receipt bytes in the ledger.
    {
      const w = world();
      w.write(previewStatusKey(environmentId, statusHead, beforeDigest), encode(statusIntentFor(desired), 1));
      assert.equal(await readLedger(w), undefined);
    }
    {
      const w = world();
      const { intent } = seedPair(w, { paired: false });
      w.write(
        previewStatusReceiptKey(environmentId, statusHead, beforeDigest),
        encode(statusReceiptFor(desired, {}, { intent: intent.entry, intentGen: intent.generation }), 1),
      );
      assert.equal(await readLedger(w), undefined);
    }
  });

  test("enforces timestamp ordering and refuses future observations or creations", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const futureCreated = new Date(Date.now() + 120_000).toISOString();

    // Receipt observed at intent.createdAt is accepted.
    {
      const times = new Map();
      const w = timedWorld(times);
      const pair = seedPair(w, {
        intentOverrides: { observed_at: "2026-12-16T10:11:12.345Z" },
        receiptOverrides: { observed_at: "2026-12-16T10:11:12.529Z" },
        createdAt: "2026-12-16T10:11:12.529Z",
        receiptCreatedAt: "2026-12-16T10:11:12.529Z",
        times,
      });
      assert.deepEqual(await readLedger(w), [pair]);
    }
    // Receipt observed 1ms before intent.createdAt (even though after intent.observed_at) is refused.
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, {
        intentOverrides: { observed_at: "2026-12-16T10:11:12.345Z" },
        receiptOverrides: { observed_at: "2026-12-16T10:11:12.528Z" },
        createdAt: "2026-12-16T10:11:12.529Z",
        receiptCreatedAt: "2026-12-16T10:11:12.900Z",
        times,
      });
      assert.equal(await readLedger(w), undefined);
    }
    // Receipt created before receipt observed_at is refused.
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, {
        receiptOverrides: { observed_at: "2026-12-16T10:11:12.600Z" },
        createdAt: "2026-12-16T10:11:12.529Z",
        receiptCreatedAt: "2026-12-16T10:11:12.599Z",
        times,
      });
      assert.equal(await readLedger(w), undefined);
    }
    // Future intent creation (unpaired).
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, { paired: false, createdAt: futureCreated, times });
      assert.equal(await readLedger(w), undefined);
    }
    // Future intent observed_at and createdAt.
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, { paired: false, intentOverrides: { observed_at: future }, createdAt: futureCreated, times });
      assert.equal(await readLedger(w), undefined);
    }
    // Future receipt creation.
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, {
        createdAt: "2026-12-16T10:11:12.529Z",
        receiptOverrides: { observed_at: "2026-12-16T10:11:12.600Z" },
        receiptCreatedAt: futureCreated,
        times,
      });
      assert.equal(await readLedger(w), undefined);
    }
    // Future receipt observed_at and createdAt.
    {
      const times = new Map();
      const w = timedWorld(times);
      seedPair(w, {
        createdAt: "2026-12-16T10:11:12.529Z",
        receiptOverrides: { observed_at: future },
        receiptCreatedAt: futureCreated,
        times,
      });
      assert.equal(await readLedger(w), undefined);
    }
  });

  test("rejects duplicate status_ids across receipts", async () => {
    const w = world();
    seedPair(w, { before: digest("1"), statusOverrides: { id: "5000000001" } });
    seedPair(w, { before: digest("2"), statusOverrides: { id: "5000000001" } });
    assert.equal(await readLedger(w), undefined);
  });

  test("refuses on listing drift or generation change during read", async () => {
    // New intent appears before the stability reread.
    {
      let listed = 0;
      const w = world({
        hooks: {
          list: (flag, call, { write: store }) => {
            if (flag === "versions" && call.url.searchParams.get("prefix") === intentPrefix && ++listed === 2) {
              store(previewStatusKey(environmentId, statusHead, digest("2")), encode(statusIntentFor(desired, {}, target, digest("2"))));
            }
          },
        },
      });
      seedPair(w, { before: digest("1") });
      assert.equal(await readLedger(w), undefined);
    }
    // New receipt appears before the stability reread.
    {
      let listed = 0;
      const w = world({
        hooks: {
          list: (flag, call, { write: store }) => {
            if (flag === "versions" && call.url.searchParams.get("prefix") === receiptPrefix && ++listed === 2) {
              const receiptEntry = statusReceiptFor(desired, {}, { before: digest("1"), intentGen: "1700000000000001" });
              store(previewStatusReceiptKey(environmentId, statusHead, digest("1")), encode(receiptEntry));
            }
          },
        },
      });
      seedPair(w, { before: digest("1"), paired: false });
      assert.equal(await readLedger(w), undefined);
    }
    // Intent appears during an empty-ledger read.
    {
      let listed = 0;
      const w = world({
        hooks: {
          list: (flag, call, { write: store }) => {
            if (flag === "versions" && call.url.searchParams.get("prefix") === intentPrefix && ++listed === 2) {
              store(previewStatusKey(environmentId, statusHead, digest("1")), encode(statusIntentFor(desired, {}, target, digest("1"))));
            }
          },
        },
      });
      assert.equal(await readLedger(w), undefined);
    }
    // Intent generation listed differs from metadata generation read.
    {
      const w = world({
        hooks: {
          list: (flag, call) => {
            if (flag === "versions" && call.url.searchParams.get("prefix") === intentPrefix) {
              return json(200, {
                items: [{
                  bucket,
                  name: previewStatusKey(environmentId, statusHead, beforeDigest),
                  generation: "1700000000000099",
                }],
              });
            }
          },
        },
      });
      seedPair(w, { paired: false });
      assert.equal(await readLedger(w), undefined);
    }
    // Receipt generation listed differs from metadata generation read.
    {
      const w = world({
        hooks: {
          list: (flag, call) => {
            if (flag === "versions" && call.url.searchParams.get("prefix") === receiptPrefix) {
              return json(200, {
                items: [{
                  bucket,
                  name: previewStatusReceiptKey(environmentId, statusHead, beforeDigest),
                  generation: "1700000000000099",
                }],
              });
            }
          },
        },
      });
      seedPair(w);
      assert.equal(await readLedger(w), undefined);
    }
    // Soft-deleted generation appears between read and stability reread.
    {
      let softListed = 0;
      const w = world({
        hooks: {
          list: (flag, call, { at }) => {
            if (flag === "softDeleted" && call.url.searchParams.get("prefix") === receiptPrefix && ++softListed === 2) {
              at(previewStatusReceiptKey(environmentId, statusHead, digest("9"))).softDeleted.push("1600000000000001");
            }
          },
        },
      });
      seedPair(w);
      assert.equal(await readLedger(w), undefined);
    }
  });

  test("refuses a foreign bucket project even when listings are empty", async () => {
    const w = world({ hooks: { bucket: () => json(200, { name: bucket, projectNumber: "1" }) } });
    assert.equal(await readLedger(w), undefined);
  });

  test("refuses invalid, unbound, Dependabot or throwing inputs without making requests", async () => {
    const w = world();
    seedPair(w);
    const dependabot = statusDesiredFor(42, statusHead, "dependabot/npm_and_yarn/x-1.2.3");
    const targetGetter = { ...target };
    Object.defineProperty(targetGetter, "generation", { enumerable: true, get: () => runtimeGeneration });
    for (const overrides of [
      { desired: undefined },
      { desired: { ...desired, extra: true } },
      { desired: dependabot },
      { desired: statusDesiredFor(42, otherHead) },
      { desired: statusDesiredFor(43) },
      { target: undefined },
      { target: coverageTargetFor(desired, { head_sha: otherHead }) },
      { target: coverageTargetFor(statusDesiredFor(43)) },
      { target: { ...target, extra: "x" } },
      { target: targetGetter },
      { target: new Proxy({ ...target }, {}) },
      { accessToken: "" },
      { accessToken: "bad token" },
      { request: undefined },
      { request: "fetch" },
    ]) {
      assert.equal(await readLedger(w, overrides), undefined, JSON.stringify(overrides));
    }
    for (const value of [
      undefined,
      null,
      "input",
      [],
      { desired, target, accessToken, get request() { throw new Error("detail"); } },
      { target, accessToken, request: w.request, get desired() { throw new Error("detail"); } },
      { desired, accessToken, request: w.request, get target() { throw new Error("detail"); } },
    ]) {
      assert.equal(await readPreviewStatusLedger(value), undefined);
    }
    assert.equal(w.calls.length, 0);
  });

  test("ignores caller-supplied prefix/path/key/bucket and snapshots desired and target before the first await", async () => {
    const w = world();
    const pair = seedPair(w);
    const mutableDesired = structuredClone(desired);
    const mutableTarget = { ...target };
    const reads = { desired: 0, target: 0 };
    const pending = readPreviewStatusLedger({
      get desired() {
        reads.desired++;
        return mutableDesired;
      },
      get target() {
        reads.target++;
        return mutableTarget;
      },
      accessToken,
      request: w.request,
      prefix: "other/prefix/",
      path: "other/path",
      key: approvalRecordKey,
      bucket: "other-bucket",
      beforeDigest: digest("9"),
    });
    mutableDesired.version.head_sha = otherHead;
    mutableDesired.branch.head_ref = "feat/other";
    mutableTarget.generation = otherGeneration;
    mutableTarget.deployment_id = "dpl_other42";
    assert.deepEqual(await pending, [pair]);
    assert.deepEqual(reads, { desired: 1, target: 1 });
  });

  test("returns fresh copies and never throws on transport or provider failures", async () => {
    const w = world();
    const pair = seedPair(w);
    const first = await readLedger(w);
    first[0].intent.entry.run_id = "1";
    first[0].receipt.entry.status_id = "1";
    assert.deepEqual(await readLedger(w), [pair]);

    for (const hooks of [
      { bucket: () => { throw new TypeError("network detail"); } },
      { list: () => { throw new TypeError("network detail"); } },
      { list: () => json(503, { error: { message: `provider ${accessToken}` } }) },
      { list: () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }) },
      { metadata: () => { throw new TypeError("network detail"); } },
    ]) {
      const broken = world({ hooks });
      seedPair(broken);
      assert.equal(await readLedger(broken), undefined);
    }
  });
});

describe("previewStatusVersions and previewStatusReceiptVersions", () => {
  test("refuse foreign repository environments, bad head SHAs and bad sources without a request", async () => {
    const w = world();
    const foreignEnv = "wp-000000-42";
    for (const reader of [previewStatusVersions, previewStatusReceiptVersions]) {
      assert.equal(await reader(w.request, accessToken, foreignEnv, statusHead), undefined);
      assert.equal(await reader(w.request, accessToken, environmentId, sha("A")), undefined);
      assert.equal(await reader(w.request, accessToken, environmentId, `${statusHead}/..`), undefined);
      assert.equal(await reader(w.request, "bad token", environmentId, statusHead), undefined);
      assert.equal(await reader("not-fn", accessToken, environmentId, statusHead), undefined);
    }
    assert.equal(w.calls.length, 0);
  });
});
