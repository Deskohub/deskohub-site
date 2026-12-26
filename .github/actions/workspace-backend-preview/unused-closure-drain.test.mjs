import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { drainReceiptKey, readConfirmedDrain, recordDrainEvidence, unusedClosureDrain } from "./drain-receipt.mjs";
import { drainConfirmationKey } from "./drain-record.mjs";
import {
  accessToken, bucket, desiredFor, json, listBase, receiptFor, sha, timedRecordWorld, world,
} from "./drain-receipt.test-utils.mjs";

const desired = desiredFor();
const receiptKey = drainReceiptKey(desired.environment_id);
const confirmationKey = drainConfirmationKey(desired.environment_id);
const keys = [receiptKey, confirmationKey];
const generation = (n) => String(1600000000000000 + n);

/** The prefix and history flag of every request, in order. */
const listed = (calls) =>
  calls.map(({ url, init }) => {
    assert.equal(`${url.origin}${url.pathname}`, listBase);
    assert.equal(init.method, "GET");
    return [url.searchParams.get("prefix"), url.searchParams.has("versions") ? "versions" : "softDeleted"];
  });

const fullScan = [
  [receiptKey, "versions"],
  [receiptKey, "softDeleted"],
  [confirmationKey, "versions"],
  [confirmationKey, "softDeleted"],
];

// The check stays silent and never falls back to the global fetch.
let output;
let restore;
beforeEach(() => {
  output = [];
  const saved = { fetch: globalThis.fetch };
  globalThis.fetch = async () => { output.push("fetch"); throw new Error("no network"); };
  for (const name of ["log", "info", "warn", "error", "debug"]) {
    saved[name] = console[name];
    console[name] = (...args) => output.push([name, ...args]);
  }
  restore = () => {
    globalThis.fetch = saved.fetch;
    for (const name of ["log", "info", "warn", "error", "debug"]) console[name] = saved[name];
  };
});
afterEach(() => {
  restore();
  assert.deepEqual(output, []);
});

const check = (storage, overrides = {}) =>
  unusedClosureDrain({ desired, accessToken, request: storage.request, ...overrides });

test("an environment with no drain history of either key is unused, read-only", async () => {
  const storage = world();
  assert.equal(await check(storage), true);
  assert.deepEqual(listed(storage.calls), fullScan);
  assert.deepEqual(storage.uploads(), []);
});

for (const key of keys) {
  const name = key === receiptKey ? "receipt" : "confirmation";
  for (const [kind, history] of [
    ["a live", { live: { generation: generation(1), bytes: new Uint8Array([0x7b, 0x7d]) } }],
    ["a replaced", { noncurrent: [{ generation: generation(1) }] }],
    ["a soft-deleted", { softDeleted: [generation(2)] }],
  ]) {
    test(`${kind} ${name} generation refuses the environment`, async () => {
      const storage = world({ objects: { [key]: history } });
      assert.equal(await check(storage), false);
      assert.deepEqual(storage.uploads(), []);
    });
  }

  for (const [kind, answer] of [
    ["a partial page", () => json(200, { items: [], nextPageToken: "more" })],
    ["a full page", () =>
      json(200, { items: Array.from({ length: 10 }, (_, n) => ({ bucket, name: key, generation: generation(n) })) })],
    ["an unreadable body", () => new Response("{not json", { status: 200 })],
    ["an unexpected item field", () => json(200, { items: [{ bucket, name: key, generation: generation(1), size: "2" }] })],
    ["another bucket", () => json(200, { items: [{ bucket: "elsewhere", name: key, generation: generation(1) }] })],
    ["a longer name under the key", () => json(200, { items: [{ bucket, name: `${key}.old`, generation: generation(1) }] })],
    ["a denied read", () => json(403, { error: { message: "provider detail" } })],
    ["a failed read", () => json(500, { error: { message: "provider detail" } })],
    ["a redirect", () => Response.redirect("https://example.invalid/", 302)],
    ["a non-response", () => ({ status: 200, json: async () => ({}) })],
    ["a transport failure", () => { throw new Error("socket hang up"); }],
  ]) {
    for (const flag of ["versions", "softDeleted"]) {
      test(`${kind} of the ${name} ${flag} history refuses the environment`, async () => {
        const storage = world({ hooks: {
          list: (listedFlag, { url }) =>
            listedFlag === flag && url.searchParams.get("prefix") === key ? answer() : undefined,
        } });
        assert.equal(await check(storage), false);
        assert.deepEqual(storage.uploads(), []);
      });
    }
  }
}

test("a recorded closure drain refuses its original head and every later head of the same PR", async () => {
  const storage = timedRecordWorld();
  const source = { desired, accessToken, request: storage.request };
  const receipt = receiptFor(desired, { observed_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal(await recordDrainEvidence(source, receipt, async () => true, async () => true), true);
  assert.notEqual(await readConfirmedDrain(source), undefined);
  const before = storage.calls.length;
  assert.equal(await check(storage), false);
  assert.equal(await check(storage, { desired: desiredFor(42, sha("b")) }), false);
  assert.equal(storage.uploads().length, 2);
  for (const { url } of storage.calls.slice(before)) {
    assert.ok(keys.includes(url.searchParams.get("prefix")));
  }
});

test("a lone receipt without confirmation still refuses every head of the PR", async () => {
  const storage = world({ objects: { [receiptKey]: { live: { generation: generation(1), bytes: new Uint8Array([1]) } } } });
  assert.equal(await check(storage, { desired: desiredFor(42, sha("d")) }), false);
});

test("another PR's drain on the same head never touches or refuses this environment", async () => {
  const sibling = desiredFor(43);
  assert.equal(sibling.version.head_sha, desired.version.head_sha);
  assert.notEqual(sibling.environment_id, desired.environment_id);
  const storage = world({ objects: {
    [drainReceiptKey(sibling.environment_id)]: { live: { generation: generation(1), bytes: new Uint8Array([1]) } },
    [drainConfirmationKey(sibling.environment_id)]: { softDeleted: [generation(2)] },
    [drainReceiptKey(desiredFor(4).environment_id)]: { noncurrent: [{ generation: generation(3) }] },
  } });
  assert.equal(await check(storage), true);
  assert.deepEqual(listed(storage.calls), fullScan);
  assert.equal(await check(storage, { desired: sibling }), false);
});

const invalidInputs = () => {
  const storage = world();
  const valid = { desired, accessToken, request: storage.request };
  const changed = (mutate) => { const copy = structuredClone(desired); mutate(copy); return copy; };
  const withGetter = (name) => {
    const input = { ...valid };
    Object.defineProperty(input, name, { enumerable: true, get: () => valid[name] });
    return input;
  };
  return { storage, cases: [
    ["no input", undefined],
    ["null", null],
    ["an array", [desired, accessToken, storage.request]],
    ["a missing request", { desired, accessToken }],
    ["a missing token", { desired, request: storage.request }],
    ["a missing desired environment", { accessToken, request: storage.request }],
    ["an alternate key", { ...valid, key: receiptKey }],
    ["an environment override", { ...valid, environmentId: desiredFor(43).environment_id }],
    ["a head override", { ...valid, headSha: sha("b") }],
    ["a reference", { ...valid, ref: "refs/pull/42/head" }],
    ["a fetch default", { desired, accessToken, request: undefined }],
    ["a non-function request", { ...valid, request: "https://storage.googleapis.com" }],
    ["an empty token", { ...valid, accessToken: "" }],
    ["a token with whitespace", { ...valid, accessToken: `${accessToken} x` }],
    ["a non-string token", { ...valid, accessToken: { toString: () => accessToken } }],
    ["a token getter", withGetter("accessToken")],
    ["a request getter", withGetter("request")],
    ["a desired getter", withGetter("desired")],
    ["an inherited field", Object.assign(Object.create({ request: storage.request }), { desired, accessToken })],
    ["a class instance", new (class { constructor() { Object.assign(this, valid); } })()],
    ["a revoked proxy", (() => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; })()],
    ["a non-canonical desired environment", { ...valid, desired: changed((copy) => { copy.extra = true; }) }],
    ["another stack", { ...valid, desired: changed((copy) => { copy.resources.state.stack = "elsewhere"; }) }],
    ["another project", { ...valid, desired: changed((copy) => { copy.resources.project = "deskohub-production"; }) }],
    ["another bucket", { ...valid, desired: changed((copy) => { copy.resources.state.bucket = "elsewhere"; }) }],
    ["a mismatched environment", { ...valid, desired: changed((copy) => { copy.environment_id = desiredFor(43).environment_id; }) }],
    ["a bad head", { ...valid, desired: changed((copy) => { copy.version.head_sha = "HEAD"; }) }],
    ["a throwing desired environment", { ...valid, desired: new Proxy({}, { get() { throw new Error("boom"); } }) }],
  ] };
};

for (const [name] of invalidInputs().cases) {
  test(`${name} is refused without a single request`, async () => {
    const { storage, cases } = invalidInputs();
    const input = cases.find(([candidate]) => candidate === name)[1];
    assert.equal(await unusedClosureDrain(input), false);
    assert.deepEqual(storage.calls, []);
  });
}

test("the input is copied once before the first request and later changes do nothing", async () => {
  const storage = world();
  const other = world({ objects: { [receiptKey]: { softDeleted: [generation(1)] } } });
  const input = { desired: structuredClone(desired), accessToken, request: storage.request };
  const pending = unusedClosureDrain(input);
  input.desired.resources.pr_number = 43;
  input.desired = desiredFor(43);
  input.accessToken = "other-access-token";
  input.request = other.request;
  assert.equal(await pending, true);
  assert.deepEqual(listed(storage.calls), fullScan);
  assert.deepEqual(other.calls, []);
});

test("a desired environment changed between the two reads keeps both keys on the copied PR", async () => {
  const mutable = structuredClone(desired);
  const storage = world({ hooks: {
    list(flag, { url }) {
      if (url.searchParams.get("prefix") === receiptKey && flag === "softDeleted") {
        Object.assign(mutable, structuredClone(desiredFor(43)));
      }
    },
  } });
  assert.equal(await unusedClosureDrain({ desired: mutable, accessToken, request: storage.request }), true);
  assert.deepEqual(listed(storage.calls), fullScan);
});

test("every request carries only the supplied token through the supplied request", async () => {
  const storage = world();
  const seen = [];
  const request = (url, init) => { seen.push(init.headers.Authorization); return storage.request(url, init); };
  assert.equal(await unusedClosureDrain({ desired, accessToken, request }), true);
  assert.deepEqual(seen, Array(4).fill(`Bearer ${accessToken}`));
});

test("a request answering for another token or bucket cannot prove the key unused", async () => {
  const storage = world();
  const confused = async (url, init) =>
    init.headers.Authorization === "Bearer other-access-token" ? storage.request(url, init) : json(401, {});
  assert.equal(await unusedClosureDrain({ desired, accessToken, request: confused }), false);
});
