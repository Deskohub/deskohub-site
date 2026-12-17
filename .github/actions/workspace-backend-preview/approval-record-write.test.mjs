import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey, approvalRecordSchema } from "./approval-record.mjs";
import { retirePreviewApproval, writePreviewApproval } from "./approval-record-write.mjs";

// A synthetic Cloud Storage. Every value is a stub; nothing here reaches a
// real bucket or provider.
const accessToken = "stub-access-token";
const repositoryId = "1015951989";
const bucket = previewEnvironmentState.bucket;
const readBase = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const uploadBase = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`;
const firstGeneration = "1700000000000001";
const secondGeneration = "1700000000000002";
const sha = (char) => char.repeat(40);

const approval = (pr, overrides = {}) => ({
  repository_id: repositoryId,
  pr_number: String(pr),
  head_sha: sha("a"),
  head_ref: `feat/pr-${pr}`,
  vercel_deployment_id: `dpl_stub${pr}`,
  neon_project_id: "stub-project",
  neon_branch_id: `br-stub-${pr}`,
  ...overrides,
});

const recordOf = (approvals) => ({ schema: approvalRecordSchema, repository_id: repositoryId, approvals });

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/**
 * One bucket holding at most the approval record. Uploads honour
 * `ifGenerationMatch` and bump the generation; an `upload` hook lets a test
 * lose, fail or race a write.
 */
const world = (record, hooks = {}) => {
  let next = BigInt(firstGeneration);
  let live = record === undefined ? undefined : { generation: String(next++), bytes: JSON.stringify(record) };
  const calls = [];
  const put = (bytes) => {
    live = { generation: String(next++), bytes };
    return live;
  };
  const request = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    const parsed = new URL(url);
    const path = `${parsed.origin}${parsed.pathname}`;
    if (init.method === "POST") {
      assert.equal(path, uploadBase);
      assert.equal(parsed.searchParams.get("uploadType"), "media");
      assert.equal(parsed.searchParams.get("name"), approvalRecordKey);
      const apply = () => {
        const match = parsed.searchParams.get("ifGenerationMatch");
        if (match === "0" ? live !== undefined : live?.generation !== match) return undefined;
        return put(init.body);
      };
      if (hooks.upload) return hooks.upload({ apply, init });
      const written = apply();
      if (!written) return json(412, { error: { code: 412, message: `leak ${accessToken}` } });
      return json(200, { bucket, name: approvalRecordKey, generation: written.generation });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    if (path === readBase) return json(200, { name: bucket, projectNumber: "759037106024" });
    assert.equal(path, `${readBase}/o/${encodeURIComponent(approvalRecordKey)}`);
    if (!live) return json(404, { error: { code: 404 } });
    if (parsed.searchParams.get("alt") === "media") {
      if (parsed.searchParams.get("ifGenerationMatch") !== live.generation) return json(412, { error: { code: 412 } });
      return new Response(live.bytes, { status: 200, headers: { "x-goog-generation": live.generation } });
    }
    return json(200, { bucket, name: approvalRecordKey, generation: live.generation });
  };
  const posts = () => calls.filter(({ init }) => init.method === "POST");
  const current = () => live && { generation: live.generation, record: JSON.parse(live.bytes) };
  return { request, calls, posts, put, current };
};

const write = (input) =>
  writePreviewApproval({ accessToken, generation: firstGeneration, authorize: () => true, ...input });

describe("writePreviewApproval", () => {
  test("adds a PR's approval at the verified generation and keeps the others", async () => {
    const others = [approval(41), approval(43)];
    const store = world(recordOf(others));
    const order = [];
    const result = await write({
      approval: approval(42),
      request: async (url, init) => {
        order.push(init.method);
        return store.request(url, init);
      },
      authorize: async () => {
        order.push("authorize");
        return true;
      },
    });
    assert.deepEqual(result, { state: "approved", generation: secondGeneration });
    assert.deepEqual(store.current(), { generation: secondGeneration, record: recordOf([...others, approval(42)]) });
    // Fresh read, authorization, one write, verifying readback.
    assert.deepEqual(order, ["GET", "GET", "GET", "authorize", "POST", "GET", "GET", "GET"]);
    const [post] = store.posts();
    assert.equal(new URL(post.url).searchParams.get("ifGenerationMatch"), firstGeneration);
    assert.equal(post.init.headers["Content-Type"], "application/json");
  });

  test("replaces only the PR's own row in place", async () => {
    const store = world(recordOf([approval(41), approval(42), approval(43)]));
    const next = approval(42, { head_sha: sha("b"), vercel_deployment_id: "dpl_stubnew" });
    assert.deepEqual(await write({ approval: next, request: store.request }), {
      state: "approved",
      generation: secondGeneration,
    });
    assert.deepEqual(store.current().record, recordOf([approval(41), next, approval(43)]));
  });

  test("approves into an explicitly empty set", async () => {
    const store = world(recordOf([]));
    assert.equal((await write({ approval: approval(42), request: store.request })).state, "approved");
    assert.deepEqual(store.current().record, recordOf([approval(42)]));
  });

  test("refuses invalid input before any request or authorization", async () => {
    const store = world(recordOf([]));
    let asked = 0;
    const authorize = () => {
      asked++;
      return true;
    };
    const { head_ref: _ref, ...missing } = approval(42);
    for (const input of [
      { request: undefined },
      { request: "fetch" },
      { authorize: undefined },
      { authorize: true },
      { accessToken: undefined },
      { accessToken: "bad token" },
      { generation: undefined },
      { generation: 1700000000000001 },
      { generation: "0" },
      { generation: "-1" },
      { generation: "01" },
      { generation: "1.5" },
    ]) {
      assert.deepEqual(await write({ approval: approval(42), request: store.request, authorize, ...input }), {
        state: "refused",
        reason: "invalid-input",
      });
    }
    for (const row of [
      undefined,
      null,
      [approval(42)],
      missing,
      { ...approval(42), extra: "x" },
      approval(42, { pr_number: 42 }),
      approval(42, { repository_id: "1" }),
      approval(42, { head_sha: "abc" }),
      approval(42, { head_ref: "refs/heads/main" }),
      approval(42, { head_ref: "main" }),
      approval(42, { head_ref: "bad..ref" }),
      approval(42, { vercel_deployment_id: "nope" }),
      approval(42, { neon_branch_id: "" }),
      approval(42, { pr_number: "042" }),
    ]) {
      assert.deepEqual(await write({ approval: row, request: store.request, authorize }), {
        state: "refused",
        reason: "invalid-approval",
      }, JSON.stringify(row));
    }
    assert.equal(asked, 0);
    assert.equal(store.calls.length, 0);
  });

  test("never creates or repairs a missing or invalid record", async () => {
    for (const record of [undefined, { schema: "other" }, recordOf([approval(1), approval(1)])]) {
      const store = world(record);
      let asked = false;
      const result = await write({ approval: approval(42), request: store.request, authorize: () => (asked = true) });
      assert.deepEqual(result, { state: "refused", reason: "record-unverified" });
      assert.equal(asked, false);
      assert.equal(store.posts().length, 0);
    }
  });

  test("refuses a generation other than the live one", async () => {
    const store = world(recordOf([approval(41)]));
    store.put(JSON.stringify(recordOf([approval(41), approval(43)])));
    const result = await write({ approval: approval(42), request: store.request });
    assert.deepEqual(result, { state: "refused", reason: "record-changed" });
    assert.equal(store.posts().length, 0);
    assert.deepEqual(await write({ approval: approval(42), request: store.request, generation: "1800000000000000" }), {
      state: "refused",
      reason: "record-changed",
    });
  });

  test("refuses a set that would share a head ref, deployment or Neon branch", async () => {
    const existing = approval(41);
    for (const overrides of [
      { head_ref: existing.head_ref },
      { vercel_deployment_id: existing.vercel_deployment_id },
      { neon_branch_id: existing.neon_branch_id },
    ]) {
      const store = world(recordOf([existing]));
      let asked = false;
      const result = await write({
        approval: approval(42, overrides),
        request: store.request,
        authorize: () => (asked = true),
      });
      assert.deepEqual(result, { state: "refused", reason: "approval-conflict" });
      assert.equal(asked, false);
      assert.equal(store.posts().length, 0);
    }
  });

  test("refuses a set over 256 KiB", async () => {
    const ref = (pr) => `feat/${String(pr).padStart(4, "0")}-${"x".repeat(150)}`;
    const rows = (count) => Array.from({ length: count }, (_, index) => approval(index + 1, { head_ref: ref(index + 1) }));
    let count = 1;
    while (JSON.stringify(recordOf(rows(count + 1))).length <= 256 * 1024) count += 1;
    const full = world(recordOf(rows(count)));
    const result = await write({ approval: approval(count + 1, { head_ref: ref(count + 1) }), request: full.request });
    assert.deepEqual(result, { state: "refused", reason: "approval-conflict" });
    assert.equal(full.posts().length, 0);

    const room = world(recordOf(rows(count - 1)));
    const last = approval(count, { head_ref: ref(count) });
    assert.equal((await write({ approval: last, request: room.request })).state, "approved");
  });

  test("writes only after authorize resolves to exactly true", async () => {
    for (const authorize of [
      () => false,
      () => "true",
      () => 1,
      async () => undefined,
      () => {
        throw new Error("denied");
      },
      () => Promise.reject(new Error("denied")),
    ]) {
      const store = world(recordOf([]));
      assert.deepEqual(await write({ approval: approval(42), request: store.request, authorize }), {
        state: "refused",
        reason: "unauthorized",
      });
      assert.equal(store.posts().length, 0);
      assert.equal(store.current().generation, firstGeneration);
    }
  });

  test("authorizes and reconfirms an approval already recorded exactly", async () => {
    const rows = [approval(41), approval(42)];
    const store = world(recordOf(rows));
    const order = [];
    const result = await write({
      approval: approval(42),
      request: async (url, init) => {
        order.push(init.method);
        return store.request(url, init);
      },
      authorize: () => {
        order.push("authorize");
        return true;
      },
    });
    assert.deepEqual(result, { state: "unchanged", generation: firstGeneration });
    assert.deepEqual(order, ["GET", "GET", "GET", "authorize", "GET", "GET", "GET"]);
    assert.equal(store.posts().length, 0);

    const denied = world(recordOf(rows));
    assert.deepEqual(await write({ approval: approval(42), request: denied.request, authorize: () => false }), {
      state: "refused",
      reason: "unauthorized",
    });
  });

  test("refuses an unchanged approval when the record moves during authorization", async () => {
    // Moved to identical content at a new generation, or to other content.
    for (const replacement of [recordOf([approval(42)]), recordOf([approval(42), approval(43)])]) {
      const store = world(recordOf([approval(42)]));
      const result = await write({
        approval: approval(42),
        request: store.request,
        authorize: () => {
          store.put(JSON.stringify(replacement));
          return true;
        },
      });
      assert.deepEqual(result, { state: "refused", reason: "record-changed" });
    }
    const vanished = world(recordOf([approval(42)]));
    const result = await write({
      approval: approval(42),
      request: vanished.request,
      authorize: () => {
        vanished.put("not json");
        return true;
      },
    });
    assert.deepEqual(result, { state: "refused", reason: "record-unverified" });
  });

  test("never overwrites a change made during authorization", async () => {
    const store = world(recordOf([approval(41)]));
    const competing = recordOf([approval(41), approval(43)]);
    const result = await write({
      approval: approval(42),
      request: store.request,
      authorize: () => {
        store.put(JSON.stringify(competing));
        return true;
      },
    });
    assert.deepEqual(result, { state: "refused", reason: "write-conflict" });
    assert.equal(store.posts().length, 1);
    assert.deepEqual(store.current(), { generation: secondGeneration, record: competing });
  });

  test("lets exactly one of concurrent same-generation approvals win", async () => {
    const store = world(recordOf([approval(41)]));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let waiting = 0;
    const authorize = async () => {
      if (++waiting === 3) release();
      await gate;
      return true;
    };
    const results = await Promise.all(
      [42, 43, 44].map((pr) => write({ approval: approval(pr), request: store.request, authorize }))
    );
    const approved = results.filter(({ state }) => state === "approved");
    assert.equal(approved.length, 1);
    assert.deepEqual(
      results.filter(({ state }) => state === "refused").map(({ reason }) => reason),
      ["write-conflict", "write-conflict"]
    );
    assert.equal(store.posts().length, 3);
    const { record, generation } = store.current();
    assert.equal(generation, approved[0].generation);
    assert.equal(record.approvals.length, 2);
    assert.deepEqual(record.approvals[0], approval(41));
  });

  test("treats a lost or unexpected write response as unconfirmed, without retry or readback", async () => {
    const outcomes = [
      ["lost after apply", ({ apply }) => {
        apply();
        throw new Error(`lost ${accessToken}`);
      }, true],
      ["lost before apply", () => {
        throw new Error("lost");
      }, false],
      ["server error", () => json(503, {}), false],
      ["redirect", () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }), false],
      ["not a Response", () => ({ status: 200 }), false],
      ["foreign object", ({ apply }) => json(200, { bucket, name: "other", generation: apply().generation }), true],
      ["same generation", ({ apply }) => {
        apply();
        return json(200, { bucket, name: approvalRecordKey, generation: firstGeneration });
      }, true],
      ["malformed generation", ({ apply }) => {
        apply();
        return json(200, { bucket, name: approvalRecordKey, generation: 7 });
      }, true],
      ["not json", ({ apply }) => {
        apply();
        return new Response("{", { status: 200 });
      }, true],
    ];
    for (const [name, upload, changed] of outcomes) {
      const store = world(recordOf([approval(41)]), { upload });
      const result = await write({ approval: approval(42), request: store.request });
      assert.deepEqual(result, { state: "refused", reason: "write-unconfirmed" }, name);
      assert.equal(store.posts().length, 1, name);
      const gets = store.calls.filter(({ init }) => init.method === "GET").length;
      assert.equal(gets, 3, `${name}: no readback`);
      assert.equal(store.current().generation, changed ? secondGeneration : firstGeneration, name);
      assert.ok(!JSON.stringify(result).includes(accessToken));
    }
  });

  test("refuses a write the readback does not confirm", async () => {
    const replacements = [
      // Overwritten again right after the write.
      (store) => store.put(JSON.stringify(recordOf([approval(42)]))),
      // Same generation reported, but different bytes stored.
      (store, written) => {
        written.bytes = JSON.stringify(recordOf([approval(41)]));
      },
      // Unreadable afterwards.
      (store) => store.put("{"),
    ];
    for (const replace of replacements) {
      let store;
      store = world(recordOf([approval(41)]), {
        upload: ({ apply }) => {
          const written = apply();
          const response = json(200, { bucket, name: approvalRecordKey, generation: written.generation });
          replace(store, written);
          return response;
        },
      });
      assert.deepEqual(await write({ approval: approval(42), request: store.request }), {
        state: "refused",
        reason: "write-unconfirmed",
      });
      assert.equal(store.posts().length, 1);
    }
  });

  test("approves in sequence from each returned generation", async () => {
    const store = world(recordOf([]));
    const first = await write({ approval: approval(42), request: store.request });
    assert.equal(first.state, "approved");
    const second = await write({ approval: approval(43), request: store.request, generation: first.generation });
    assert.equal(second.state, "approved");
    const stale = await write({ approval: approval(44), request: store.request, generation: first.generation });
    assert.deepEqual(stale, { state: "refused", reason: "record-changed" });
    assert.deepEqual(store.current(), { generation: second.generation, record: recordOf([approval(42), approval(43)]) });
  });
});

const retire = (input) =>
  retirePreviewApproval({ accessToken, generation: firstGeneration, authorize: () => true, ...input });

const unconfirmedOutcomes = [
  ["lost after apply", ({ apply }) => {
    apply();
    throw new Error(`lost ${accessToken}`);
  }, true],
  ["lost before apply", () => {
    throw new Error("lost");
  }, false],
  ["server error", () => json(503, { error: { message: `leak ${accessToken}` } }), false],
  ["not a Response", () => ({ status: 200 }), false],
  ["foreign object", ({ apply }) => json(200, { bucket, name: "other", generation: apply().generation }), true],
  ["same generation", ({ apply }) => {
    apply();
    return json(200, { bucket, name: approvalRecordKey, generation: firstGeneration });
  }, true],
  ["not json", ({ apply }) => {
    apply();
    return new Response("{", { status: 200 });
  }, true],
];

describe("retirePreviewApproval", () => {
  test("removes exactly the approved row at the verified generation and keeps every other row in order", async () => {
    const others = [approval(41), approval(43)];
    const store = world(recordOf([approval(41), approval(42), approval(43)]));
    const order = [];
    const result = await retire({
      approval: approval(42),
      request: async (url, init) => {
        order.push(init.method);
        return store.request(url, init);
      },
      authorize: async (...args) => {
        order.push(`authorize:${args.length}`);
        return true;
      },
    });
    assert.deepEqual(result, { state: "retired", generation: secondGeneration });
    assert.deepEqual(store.current(), { generation: secondGeneration, record: recordOf(others) });
    assert.deepEqual(order, ["GET", "GET", "GET", "authorize:0", "POST", "GET", "GET", "GET"]);
    const [post] = store.posts();
    assert.equal(new URL(post.url).searchParams.get("ifGenerationMatch"), firstGeneration);
    assert.equal(post.init.body, JSON.stringify(recordOf(others)));
  });

  test("leaves a valid empty repository record after retiring the last approval", async () => {
    const store = world(recordOf([approval(42)]));
    assert.deepEqual(await retire({ approval: approval(42), request: store.request }), {
      state: "retired",
      generation: secondGeneration,
    });
    assert.deepEqual(store.current().record, recordOf([]));
    // The empty set still accepts a later approval from the returned generation.
    const next = await write({ approval: approval(43), request: store.request, generation: secondGeneration });
    assert.equal(next.state, "approved");
  });

  test("keeps an independent sibling on the same head commit", async () => {
    const sibling = approval(43, { head_sha: sha("a") });
    const store = world(recordOf([approval(42), sibling]));
    assert.equal((await retire({ approval: approval(42), request: store.request })).state, "retired");
    assert.deepEqual(store.current().record, recordOf([sibling]));
  });

  test("refuses an approval identity that differs from the recorded row in any field", async () => {
    const recorded = approval(42);
    const sibling = approval(43);
    const substitutions = [
      [{ head_sha: sha("b") }, "approval-changed"],
      [{ head_ref: "feat/other" }, "approval-changed"],
      [{ vercel_deployment_id: "dpl_stubother" }, "approval-changed"],
      [{ neon_project_id: "other-project" }, "approval-changed"],
      [{ neon_branch_id: "br-stub-other" }, "approval-changed"],
      // Another PR's number with this row's other fields, or the branch alone.
      [{ pr_number: "43" }, "approval-changed"],
      [{ pr_number: "44" }, "approval-absent"],
      [{ ...sibling, pr_number: "44" }, "approval-absent"],
    ];
    for (const [overrides, reason] of substitutions) {
      const store = world(recordOf([recorded, sibling]));
      let asked = false;
      const result = await retire({
        approval: approval(42, overrides),
        request: store.request,
        authorize: () => (asked = true),
      });
      assert.deepEqual(result, { state: "refused", reason }, JSON.stringify(overrides));
      assert.equal(asked, false);
      assert.equal(store.posts().length, 0);
      assert.deepEqual(store.current().record, recordOf([recorded, sibling]));
    }
  });

  test("never upserts into or repairs a record without the approval", async () => {
    const empty = world(recordOf([]));
    assert.deepEqual(await retire({ approval: approval(42), request: empty.request }), {
      state: "refused",
      reason: "approval-absent",
    });
    assert.equal(empty.posts().length, 0);
    for (const record of [undefined, { schema: "other" }, recordOf([approval(42), approval(42)])]) {
      const store = world(record);
      let asked = false;
      const result = await retire({ approval: approval(42), request: store.request, authorize: () => (asked = true) });
      assert.deepEqual(result, { state: "refused", reason: "record-unverified" });
      assert.equal(asked, false);
      assert.equal(store.posts().length, 0);
    }
  });

  test("refuses a generation other than the live one before authorization", async () => {
    const store = world(recordOf([approval(42)]));
    store.put(JSON.stringify(recordOf([approval(42)])));
    let asked = false;
    for (const generation of [firstGeneration, "1800000000000000"]) {
      assert.deepEqual(
        await retire({ approval: approval(42), request: store.request, generation, authorize: () => (asked = true) }),
        { state: "refused", reason: "record-changed" }
      );
    }
    assert.equal(asked, false);
    assert.equal(store.posts().length, 0);
  });

  test("refuses malformed or unsafe input before any request or authorization", async () => {
    const store = world(recordOf([approval(42)]));
    let asked = 0;
    const authorize = () => {
      asked++;
      return true;
    };
    const base = () => ({ approval: approval(42), generation: firstGeneration, accessToken, request: store.request, authorize });
    const withGetter = (object, key) => {
      const value = object[key];
      Object.defineProperty(object, key, { get: () => value, enumerable: true, configurable: true });
      return object;
    };
    const inputs = [
      undefined,
      null,
      "input",
      [],
      { ...base(), request: undefined },
      { ...base(), request: "fetch" },
      { ...base(), authorize: undefined },
      { ...base(), authorize: true },
      { ...base(), accessToken: "bad token" },
      { ...base(), accessToken: new String(accessToken) },
      { ...base(), generation: undefined },
      { ...base(), generation: 1700000000000001 },
      { ...base(), generation: 1700000000000001n },
      { ...base(), generation: new String(firstGeneration) },
      { ...base(), generation: { toString: () => firstGeneration } },
      { ...base(), generation: "0" },
      { ...base(), generation: "01" },
      // Hidden, extra, symbol, accessor and inherited input fields.
      { ...base(), extra: true },
      { ...base(), [Symbol("extra")]: true },
      Object.defineProperty(base(), "hidden", { value: true, enumerable: false }),
      withGetter(base(), "generation"),
      withGetter(base(), "request"),
      Object.defineProperty(base(), "generation", { value: firstGeneration, enumerable: false }),
      Object.assign(Object.create(base()), {}),
      Object.assign(Object.create({ approval: approval(42) }), (({ approval: _, ...rest }) => rest)(base())),
      Object.setPrototypeOf(base(), { polluted: true }),
      new Proxy(base(), { ownKeys: () => { throw new Error("trap"); } }),
    ];
    for (const [index, input] of inputs.entries()) {
      assert.deepEqual(await retirePreviewApproval(input), { state: "refused", reason: "invalid-input" }, `input ${index}`);
    }
    const { head_ref: _ref, ...missing } = approval(42);
    const rows = [
      undefined,
      null,
      [approval(42)],
      missing,
      { ...approval(42), extra: "x" },
      { ...approval(42), [Symbol("extra")]: "x" },
      Object.defineProperty(approval(42), "hidden", { value: "x", enumerable: false }),
      withGetter(approval(42), "pr_number"),
      Object.defineProperty(approval(42), "pr_number", { value: "42", enumerable: false }),
      Object.create(approval(42)),
      Object.assign(Object.create({ head_ref: "feat/pr-42" }), missing),
      Object.setPrototypeOf(approval(42), Array.prototype),
      approval(42, { pr_number: 42 }),
      approval(42, { pr_number: new String("42") }),
      approval(42, { pr_number: { toString: () => "42" } }),
      approval(42, { pr_number: "042" }),
      approval(42, { repository_id: "1" }),
      approval(42, { head_sha: "abc" }),
      approval(42, { head_ref: "refs/heads/feat/pr-42" }),
      approval(42, { vercel_deployment_id: "nope" }),
      approval(42, { neon_branch_id: "" }),
      new Proxy(approval(42), { getOwnPropertyDescriptor: () => { throw new Error("trap"); } }),
    ];
    for (const [index, row] of rows.entries()) {
      assert.deepEqual(await retirePreviewApproval({ ...base(), approval: row }), {
        state: "refused",
        reason: "invalid-approval",
      }, `row ${index}`);
    }
    assert.equal(asked, 0);
    assert.equal(store.calls.length, 0);
  });

  test("copies every input before the first await", async () => {
    const store = world(recordOf([approval(41), approval(42)]));
    const row = approval(42);
    const input = { approval: row, generation: firstGeneration, accessToken, request: store.request, authorize: () => true };
    const pending = retirePreviewApproval(input);
    // Substitute every field, and the row's identity, while the call awaits.
    Object.assign(row, approval(41));
    input.approval = approval(41);
    input.generation = "1800000000000000";
    input.accessToken = "other-token";
    input.request = () => {
      throw new Error("substituted transport");
    };
    input.authorize = () => false;
    assert.deepEqual(await pending, { state: "retired", generation: secondGeneration });
    assert.deepEqual(store.current().record, recordOf([approval(41)]));
  });

  test("ignores mutation of the caller's row during authorization", async () => {
    const store = world(recordOf([approval(41), approval(42)]));
    const row = approval(42);
    const result = await retire({
      approval: row,
      request: store.request,
      authorize: () => {
        Object.assign(row, approval(41));
        return true;
      },
    });
    assert.equal(result.state, "retired");
    assert.deepEqual(store.current().record, recordOf([approval(41)]));
  });

  test("retires only after authorize resolves to exactly true, asking once", async () => {
    for (const decision of [
      () => false,
      () => "true",
      () => 1,
      () => ({ then: (resolve) => resolve("yes") }),
      async () => undefined,
      () => {
        throw new Error("denied");
      },
      () => Promise.reject(new Error("denied")),
    ]) {
      const store = world(recordOf([approval(42)]));
      let asked = 0;
      const authorize = (...args) => {
        asked++;
        return decision(...args);
      };
      assert.deepEqual(await retire({ approval: approval(42), request: store.request, authorize }), {
        state: "refused",
        reason: "unauthorized",
      });
      assert.equal(asked, 1);
      assert.equal(store.posts().length, 0);
      assert.equal(store.current().generation, firstGeneration);
    }
    const store = world(recordOf([approval(42)]));
    let asked = 0;
    await retire({ approval: approval(42), request: store.request, authorize: () => ++asked > 0 });
    assert.equal(asked, 1);
  });

  test("never overwrites a change made during authorization", async () => {
    for (const competing of [recordOf([approval(42), approval(43)]), recordOf([]), recordOf([approval(42)])]) {
      const store = world(recordOf([approval(42)]));
      const result = await retire({
        approval: approval(42),
        request: store.request,
        authorize: () => {
          store.put(JSON.stringify(competing));
          return true;
        },
      });
      assert.deepEqual(result, { state: "refused", reason: "write-conflict" });
      assert.equal(store.posts().length, 1);
      assert.deepEqual(store.current(), { generation: secondGeneration, record: competing });
    }
  });

  test("lets exactly one of concurrent same-generation writers win", async () => {
    const start = [approval(41), approval(42), approval(43)];
    const store = world(recordOf(start));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let waiting = 0;
    const authorize = async () => {
      if (++waiting === 3) release();
      await gate;
      return true;
    };
    const results = await Promise.all([
      retire({ approval: approval(41), request: store.request, authorize }),
      retire({ approval: approval(42), request: store.request, authorize }),
      write({ approval: approval(44), request: store.request, authorize }),
    ]);
    const winners = results.filter(({ state }) => state !== "refused");
    assert.equal(winners.length, 1);
    assert.deepEqual(
      results.filter(({ state }) => state === "refused").map(({ reason }) => reason),
      ["write-conflict", "write-conflict"]
    );
    assert.equal(store.posts().length, 3);
    assert.equal(store.current().generation, winners[0].generation);
    const index = results.indexOf(winners[0]);
    const expected = index === 2 ? [...start, approval(44)] : start.filter((_, row) => row !== index);
    assert.deepEqual(store.current().record, recordOf(expected));
  });

  test("treats a lost or unexpected write response as unconfirmed, without retry or readback", async () => {
    for (const [name, upload, changed] of unconfirmedOutcomes) {
      const store = world(recordOf([approval(41), approval(42)]), { upload });
      let asked = 0;
      const result = await retire({ approval: approval(42), request: store.request, authorize: () => ++asked > 0 });
      assert.deepEqual(result, { state: "refused", reason: "write-unconfirmed" }, name);
      assert.equal(asked, 1, name);
      assert.equal(store.posts().length, 1, name);
      assert.equal(store.calls.filter(({ init }) => init.method === "GET").length, 3, `${name}: no readback`);
      assert.equal(store.current().generation, changed ? secondGeneration : firstGeneration, name);
      assert.ok(!JSON.stringify(result).includes(accessToken), name);
    }
  });

  test("refuses a retirement the readback does not confirm", async () => {
    const drifts = [
      // Overwritten again, even with the same set, right after the write.
      (store) => store.put(JSON.stringify(recordOf([approval(41)]))),
      // The approval reappears at the reported generation.
      (store, written) => {
        written.bytes = JSON.stringify(recordOf([approval(41), approval(42)]));
      },
      // A sibling row is dropped or reordered at the reported generation.
      (store, written) => {
        written.bytes = JSON.stringify(recordOf([]));
      },
      (store, written) => {
        written.bytes = JSON.stringify(recordOf([approval(43), approval(41)]));
      },
      // Unreadable afterwards.
      (store) => store.put("{"),
    ];
    for (const [index, drift] of drifts.entries()) {
      let store;
      store = world(recordOf([approval(41), approval(42), approval(43)]), {
        upload: ({ apply }) => {
          const written = apply();
          const response = json(200, { bucket, name: approvalRecordKey, generation: written.generation });
          drift(store, written);
          return response;
        },
      });
      assert.deepEqual(await retire({ approval: approval(42), request: store.request }), {
        state: "refused",
        reason: "write-unconfirmed",
      }, `drift ${index}`);
      assert.equal(store.posts().length, 1);
    }
  });

  test("retires in sequence only from each returned generation", async () => {
    const store = world(recordOf([approval(41), approval(42)]));
    const first = await retire({ approval: approval(41), request: store.request });
    assert.equal(first.state, "retired");
    const stale = await retire({ approval: approval(42), request: store.request });
    assert.deepEqual(stale, { state: "refused", reason: "record-changed" });
    const again = await retire({ approval: approval(41), request: store.request, generation: first.generation });
    assert.deepEqual(again, { state: "refused", reason: "approval-absent" });
    const second = await retire({ approval: approval(42), request: store.request, generation: first.generation });
    assert.equal(second.state, "retired");
    assert.notEqual(second.generation, first.generation);
    assert.deepEqual(store.current(), { generation: second.generation, record: recordOf([]) });
  });
});
