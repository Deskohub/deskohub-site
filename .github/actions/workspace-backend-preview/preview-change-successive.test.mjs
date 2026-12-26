// The successive preview change form: a handoff after an earlier completed
// one. Every value is a stub; nothing reaches a real bucket or the network.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { describe, test } from "node:test";
import { approvalReleaseKey } from "./approval-release-record.mjs";
import { releaseFor } from "./approval-release.test-utils.mjs";
import { accessToken, bucket, digest, encode, json, receiptFor, sha, world } from "./drain-receipt.test-utils.mjs";
import {
  previewChangeKey,
  previewChangeSchema,
  readPreviewChange,
  successivePreviewChangeSchema,
  unusedPreviewChange,
  writePreviewChange,
} from "./preview-change-journal.mjs";
import {
  changeFor,
  incomingFor,
  incomingHead,
  outgoingHead,
  successiveChangeFor,
} from "./preview-change-journal.test-utils.mjs";
import { maxPreviewChangeBytes, successivePreviewChangeSchema as recordSchema } from "./preview-change-record.mjs";
import * as storage from "./record-storage-write.mjs";

const { createPreviewChangeRecord } = storage;

const desired = incomingFor();
const environmentId = desired.environment_id;
const key = previewChangeKey(environmentId, incomingHead);
const createdAt = "2026-12-16T10:11:12.529Z";
const first = changeFor();
const firstBytes = encode(first);
const successive = successiveChangeFor();
const successiveBytes = encode(successive);
const linkage = digest("5");

const write = (w, overrides = {}) =>
  writePreviewChange({
    desired, accessToken, request: w.request, entry: successive, authorize: async () => true, ...overrides,
  });
const read = (w, overrides = {}) => readPreviewChange({ desired, accessToken, request: w.request, ...overrides });
const unused = (w, overrides = {}) => unusedPreviewChange({ desired, accessToken, request: w.request, ...overrides });
const refused = (reason) => ({ state: "refused", reason });

/** `entry` with `field` moved to just before `before`. */
const moved = (entry, field, before) =>
  Object.fromEntries(Object.entries(entry).filter(([name]) => name !== field).flatMap((pair) =>
    pair[0] === before ? [[field, entry[field]], pair] : [pair]));

/** A bucket already holding `bytes` as the sole original generation of the change key. */
const stored = (bytes, hooks = {}) => {
  const w = world({ hooks });
  w.write(key, bytes);
  return w;
};

/** Successive entries that differ from canonical by exactly one defect. */
const malformedSuccessive = () => {
  const { previous_publication_digest: _linkage, ...missing } = successive;
  const withGetter = { ...successive };
  Object.defineProperty(withGetter, "previous_publication_digest", { enumerable: true, get: () => linkage });
  const hidden = { ...successive };
  Object.defineProperty(hidden, "previous_publication_digest", { enumerable: false, value: linkage });
  return {
    "the successive schema without the linkage": missing,
    "the first schema with the linkage": successiveChangeFor(desired, { schema: previewChangeSchema }),
    "an unknown schema with the linkage": successiveChangeFor(desired, { schema: "workspace-preview-change/v5" }),
    "an unknown schema without the linkage": changeFor(desired, { schema: "workspace-preview-change/v5" }),
    "the retired successive schema": successiveChangeFor(desired, { schema: "workspace-preview-change/v2" }),
    "the retired successive shape": (({ previous_callback_origin_digest: _p, callback_origin_digest: _c, ...rest }) =>
      ({ ...rest, schema: "workspace-preview-change/v2" }))(successive),
    "the successive schema without callback origins": (({ previous_callback_origin_digest: _p, callback_origin_digest: _c, ...rest }) =>
      rest)(successive),
    "equal callback origins": successiveChangeFor(desired, { callback_origin_digest: successive.previous_callback_origin_digest }),
    "a raw incoming callback origin": successiveChangeFor(desired, { callback_origin_digest: "https://wp-42-bbbbbbbbbbbbbbbb.preview.invalid" }),
    "a prefixed outgoing callback origin": successiveChangeFor(desired, {
      previous_callback_origin_digest: `sha256:${successive.previous_callback_origin_digest}`,
    }),
    "the linkage before observed_at": moved(successive, "previous_publication_digest", "observed_at"),
    "the linkage first": moved(successive, "previous_publication_digest", "schema"),
    "a field after the linkage": { ...successive, extra: "x" },
    "a second linkage": { ...successive, previous_publication_digest_2: linkage },
    "an uppercase linkage": successiveChangeFor(desired, { previous_publication_digest: digest("A") }),
    "a short linkage": successiveChangeFor(desired, { previous_publication_digest: linkage.slice(1) }),
    "a long linkage": successiveChangeFor(desired, { previous_publication_digest: `${linkage}0` }),
    "a prefixed linkage": successiveChangeFor(desired, { previous_publication_digest: `sha256:${linkage}` }),
    "a non-hex linkage": successiveChangeFor(desired, { previous_publication_digest: digest("g") }),
    "a linkage with a newline": successiveChangeFor(desired, { previous_publication_digest: `${linkage}\n` }),
    "an empty linkage": successiveChangeFor(desired, { previous_publication_digest: "" }),
    "a numeric linkage": successiveChangeFor(desired, { previous_publication_digest: 5 }),
    "a boxed linkage": successiveChangeFor(desired, { previous_publication_digest: Object(linkage) }),
    "an array linkage": successiveChangeFor(desired, { previous_publication_digest: [linkage] }),
    "a null linkage": successiveChangeFor(desired, { previous_publication_digest: null }),
    "a getter linkage": withGetter,
    "a hidden linkage": hidden,
    "a symbol field": { ...successive, [Symbol("extra")]: "x" },
    "an inherited entry": Object.create(successive),
    "a null-prototype entry": Object.assign(Object.create(null), successive),
    "another incoming head": successiveChangeFor(desired, { head_sha: sha("d") }),
    "the outgoing head as incoming": successiveChangeFor(desired, { head_sha: outgoingHead, previous_head_sha: incomingHead }),
    "another PR": successiveChangeFor(incomingFor(43)),
    "another branch": successiveChangeFor(desired, { head_ref: "feat/other" }),
    "equal deployments": successiveChangeFor(desired, { previous_deployment_id: "dpl_incoming42" }),
    "a second run attempt": successiveChangeFor(desired, { run_attempt: "2" }),
    "a whole-second observation": successiveChangeFor(desired, { observed_at: "2026-12-16T10:11:12Z" }),
    "an uppercase previous digest": successiveChangeFor(desired, { previous_digest: digest("A") }),
  };
};

describe("successive preview change schema", () => {
  test("is its own schema, re-exported by the journal, under the same key", () => {
    assert.equal(successivePreviewChangeSchema, "workspace-preview-change/v4");
    assert.equal(recordSchema, successivePreviewChangeSchema);
    assert.equal(previewChangeSchema, "workspace-preview-change/v3");
    assert.equal(key, `preview-changes/v1/${environmentId}/${incomingHead}.json`);
    assert.ok(successiveBytes.byteLength < maxPreviewChangeBytes);
  });
});

describe("writePreviewChange with a successive change", () => {
  test("creates it, stores exactly the first bytes under the successive schema plus the linkage, and reads it back", async () => {
    const w = world();
    assert.deepEqual(await write(w), { state: "created", generation: "1700000000000001" });
    const text = new TextDecoder().decode(w.uploads()[0].bytes);
    const firstText = new TextDecoder().decode(firstBytes);
    assert.equal(
      text,
      `${firstText.slice(0, -1).replace(`"schema":"${previewChangeSchema}"`, `"schema":"${successivePreviewChangeSchema}"`)}` +
        `,"previous_publication_digest":"${linkage}"}`
    );
    assert.deepEqual(w.uploads()[0].bytes, successiveBytes);
    const found = await read(w);
    assert.deepEqual(found, { generation: "1700000000000001", createdAt, entry: successive });
    assert.deepEqual(Object.keys(found.entry), Object.keys(successive));
    assert.equal(Object.keys(found.entry).at(-1), "previous_publication_digest");
    assert.equal(await unused(w), false);
  });

  test("leaves the first form's bytes unchanged", async () => {
    const w = world();
    assert.equal((await write(w, { entry: first })).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, firstBytes);
    assert.ok(!new TextDecoder().decode(firstBytes).includes("previous_publication_digest"));
    assert.deepEqual((await read(w)).entry, first);
  });

  for (const [name, entry] of Object.entries(malformedSuccessive())) {
    test(`refuses ${name} without a request or authorization`, async () => {
      const w = world();
      let asked = false;
      const result = await write(w, { entry, authorize: () => (asked = true) });
      assert.deepEqual(result, refused("invalid-input"));
      assert.equal(asked, false);
      assert.equal(w.calls.length, 0);
    });
  }

  test("snapshots the entry once and never runs a getter, even through a proxy", async () => {
    const counts = { ownKeys: 0, get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0 };
    const proxy = new Proxy({ ...successive }, {
      ownKeys: (target) => (counts.ownKeys++, Reflect.ownKeys(target)),
      get: (target, name) => (counts.get++, Reflect.get(target, name)),
      getOwnPropertyDescriptor: (target, name) =>
        (counts.getOwnPropertyDescriptor++, Reflect.getOwnPropertyDescriptor(target, name)),
      getPrototypeOf: (target) => (counts.getPrototypeOf++, Reflect.getPrototypeOf(target)),
    });
    const w = world();
    assert.equal((await write(w, { entry: proxy })).state, "created");
    assert.deepEqual(counts, {
      ownKeys: 1, get: 0, getOwnPropertyDescriptor: Object.keys(successive).length, getPrototypeOf: 1,
    });
    assert.deepEqual(w.uploads()[0].bytes, successiveBytes);
  });

  test("a proxy that answers each form in turn cannot mix them", async () => {
    for (const forms of [[first, successive], [successive, first]]) {
      let calls = 0;
      const proxy = new Proxy({ ...forms[0] }, {
        ownKeys: () => Reflect.ownKeys(forms[Math.min(calls++, 1)]),
        getOwnPropertyDescriptor: (_target, name) =>
          Reflect.getOwnPropertyDescriptor(forms[Math.min(calls - 1, 1)], name),
      });
      const w = world();
      const result = await write(w, { entry: proxy });
      assert.equal(calls, 1);
      // One snapshot of the first answer, whole and consistent.
      assert.equal(result.state, "created");
      assert.deepEqual(w.uploads()[0].bytes, encode(forms[0]));
    }
  });

  test("copies the entry before the first await", async () => {
    const w = world();
    const mutable = { ...successive };
    const pending = write(w, { entry: mutable });
    mutable.previous_publication_digest = digest("6");
    mutable.schema = previewChangeSchema;
    delete mutable.previous_publication_digest;
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, successiveBytes);
  });

  test("accepts an observation at the bucket's creation instant and refuses a readback created before it", async () => {
    const atCreation = successiveChangeFor(desired, { observed_at: createdAt });
    const w = world();
    assert.equal((await write(w, { entry: atCreation })).state, "created");
    assert.deepEqual((await read(w)).entry, atCreation);
    const early = world({
      hooks: {
        metadata: (_call, entryState) =>
          json(200, { bucket, name: key, generation: entryState.live.generation,
            timeCreated: "2026-12-16T10:11:12.344Z" }),
      },
    });
    assert.deepEqual(await write(early), refused("write-unconfirmed"));
  });

  for (const [name, holder] of [["first", firstBytes], ["successive", successiveBytes]]) {
    for (const [other, entry] of [["first", first], ["successive", successive]]) {
      test(`a stored ${name} change keeps a ${other} change from replacing or replaying it`, async () => {
        const w = stored(holder);
        let asked = false;
        assert.deepEqual(await write(w, { entry, authorize: () => (asked = true) }), refused("history-present"));
        assert.equal(asked, false);
        assert.equal(w.uploads().length, 0);
        assert.deepEqual((await read(w)).entry, name === "first" ? first : successive);
      });
    }
  }

  test("lets exactly one of a concurrent first and successive writer create the change", async () => {
    for (const order of [[first, successive], [successive, first]]) {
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
      const results = await Promise.all(order.map((entry) => write(w, { entry, authorize })));
      assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
      assert.deepEqual(results.find(({ state }) => state === "refused"), refused("write-conflict"));
      assert.ok(w.uploads().every(({ url }) => url.searchParams.get("ifGenerationMatch") === "0"));
      const winner = order[results.findIndex(({ state }) => state === "created")];
      assert.deepEqual((await read(w)).entry, winner);
    }
  });

  test("lets exactly one of two concurrent successive writers with different linkage create the change", async () => {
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
    const rival = successiveChangeFor(desired, { previous_publication_digest: digest("6") });
    const results = await Promise.all([write(w, { authorize }), write(w, { authorize, entry: rival })]);
    assert.deepEqual(results.map(({ state }) => state).sort(), ["created", "refused"]);
    assert.deepEqual((await read(w)).entry, results[0].state === "created" ? successive : rival);
  });

  test("never replays an ambiguous reply and leaves the stored change readable", async () => {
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
    assert.deepEqual(await read(w), { generation: "1700000000000001", createdAt, entry: successive });
    assert.deepEqual(await write(w, { entry: first, authorize: assert.fail }), refused("history-present"));
    assert.equal(w.uploads().length, 1);
  });

  test("binds the successive change to its own incoming head and PR", async () => {
    const w = world();
    const nextHead = incomingFor(42, sha("d"));
    // B's successive change cannot be written under C's environment, nor another PR's.
    assert.deepEqual(await write(w, { desired: nextHead }), refused("invalid-input"));
    assert.deepEqual(await write(w, { desired: incomingFor(43) }), refused("invalid-input"));
    assert.equal(w.calls.length, 0);
    // A successive B to D handoff is its own record, beside a first A to B one.
    const onward = successiveChangeFor(nextHead, {
      previous_head_sha: incomingHead, previous_deployment_id: "dpl_incoming42", vercel_deployment_id: "dpl_next42",
    });
    assert.equal((await write(w, { entry: first })).state, "created");
    assert.equal((await write(w, { desired: nextHead, entry: onward })).state, "created");
    assert.deepEqual((await read(w)).entry, first);
    assert.deepEqual((await read(w, { desired: nextHead })).entry, onward);
    assert.equal(await read(w, { desired: incomingFor(43) }), undefined);
  });
});

describe("readPreviewChange with a successive change", () => {
  const variant = (replace) => new TextEncoder().encode(replace(new TextDecoder().decode(successiveBytes)));
  const bytesCases = {
    "indented JSON": encode(successive, 1),
    "a trailing newline": new Uint8Array([...successiveBytes, 0x0a]),
    "a byte order mark": new Uint8Array([0xef, 0xbb, 0xbf, ...successiveBytes]),
    "a duplicated linkage": variant((text) =>
      text.replace(`"previous_publication_digest":"${linkage}"`,
        `"previous_publication_digest":"${digest("6")}","previous_publication_digest":"${linkage}"`)),
    "an escaped linkage name": variant((text) =>
      text.replace('"previous_publication_digest"', '"previous\\u005fpublication_digest"')),
    "an observation after the bucket created it":
      encode(successiveChangeFor(desired, { observed_at: "2026-12-16T10:11:12.530Z" })),
    ...Object.fromEntries(Object.entries(malformedSuccessive())
      .filter(([, entry]) => Object.getPrototypeOf(entry) === Object.prototype)
      .map(([name, entry]) => [name, encode(entry)])),
  };
  // JSON unboxes a string, keeps a getter's value and drops a symbol, so
  // those encode canonically and are left to the entry checks above.
  const canonicallyEncoded = ["a boxed linkage", "a getter linkage", "a symbol field"];
  const noncanonical = Object.entries(bytesCases).filter(([name]) => !canonicallyEncoded.includes(name));
  test("every other stored-bytes case differs from the canonical bytes", () => {
    for (const name of canonicallyEncoded) assert.deepEqual(bytesCases[name], successiveBytes, name);
    for (const [name, bytes] of noncanonical) assert.ok(!Buffer.from(bytes).equals(successiveBytes), name);
  });
  for (const [name, bytes] of noncanonical) {
    test(`is undefined for ${name}`, async () => {
      const w = stored(bytes);
      assert.equal(await read(w), undefined);
      assert.equal(w.uploads().length, 0);
    });
  }

  test("is undefined for a successive change stored under another head's key", async () => {
    const w = world();
    w.write(previewChangeKey(environmentId, sha("d")), successiveBytes);
    assert.equal(await read(w, { desired: incomingFor(42, sha("d")) }), undefined);
    assert.equal(await read(w), undefined);
  });

  test("other write-once records do not stand in for a successive change", async () => {
    const w = world();
    w.write(approvalReleaseKey(environmentId), encode(releaseFor("42", { head_sha: incomingHead })));
    w.write(key, encode(receiptFor(desired)));
    assert.equal(await read(w), undefined);
  });
});

describe("the change writer with a successive change", () => {
  const source = (w, asked) => ({
    request: w.request, accessToken, authorize: () => (asked.push(true), true),
  });

  test("stores canonical successive bytes at the key of the head they name", async () => {
    const w = world();
    const asked = [];
    assert.equal((await createPreviewChangeRecord({ ...source(w, asked), key, bytes: successiveBytes })).state, "created");
    assert.equal(asked.length, 1);
    assert.deepEqual((await read(w)).entry, successive);
  });

  test("refuses malformed, mixed or misplaced successive bytes without a request", async () => {
    const w = world();
    const asked = [];
    const cases = [
      [previewChangeKey(environmentId, sha("d")), successiveBytes],
      [previewChangeKey(incomingFor(43).environment_id, incomingHead), successiveBytes],
      [approvalReleaseKey(environmentId), successiveBytes],
      [key, encode(successive, 2)],
      [key, new Uint8Array([...successiveBytes, 0x0a])],
      // The storage boundary binds the head by key; only the journal pins the branch.
      ...Object.entries(malformedSuccessive())
        .filter(([name, entry]) => name !== "another branch" && Object.getPrototypeOf(entry) === Object.prototype)
        .map(([, entry]) => encode(entry))
        .filter((bytes) => !Buffer.from(bytes).equals(successiveBytes))
        .map((bytes) => [key, bytes]),
    ];
    for (const [target, bytes] of cases) {
      assert.deepEqual(await createPreviewChangeRecord({ ...source(w, asked), key: target, bytes }), refused("invalid-input"));
    }
    assert.equal(asked.length, 0);
    assert.equal(w.calls.length, 0);
  });

  test("copies its bytes before the first await", async () => {
    const w = world();
    const bytes = new Uint8Array(successiveBytes);
    const pending = createPreviewChangeRecord({ ...source(w, []), key, bytes });
    bytes.fill(0x20);
    assert.equal((await pending).state, "created");
    assert.deepEqual(w.uploads()[0].bytes, successiveBytes);
  });

  test("every other writer refuses successive bytes", async () => {
    const w = world();
    const writers = Object.keys(storage).filter((name) => name.startsWith("create") && name !== "createPreviewChangeRecord");
    assert.ok(writers.length > 0);
    for (const name of writers) {
      for (const target of [key, approvalReleaseKey(environmentId)]) {
        assert.deepEqual(
          await storage[name]({ key: target, accessToken, request: w.request, authorize: assert.fail, bytes: successiveBytes }),
          refused("invalid-input"),
          name
        );
      }
    }
    assert.equal(w.calls.length, 0);
  });
});
