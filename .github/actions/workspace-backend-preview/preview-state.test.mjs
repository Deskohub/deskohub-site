import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  isEmptyPreviewStage, isEmptyPreviewStages, observePreviewRecordStage, observePreviewStage, observePreviewStages,
  previewRecordStateKey, previewStackPrefix, previewStagePrefix, previewStateKey,
} from "./preview-state.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const recordStack = "DeskohubWorkspacePreviewRecord";

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A request stub that records every call and answers with `respond`. */
const recorder = (respond) => {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return respond(new URL(url), init);
  };
  return { calls, request };
};

/** A fake bucket listing that filters names by prefix the way Cloud Storage does. */
const bucketOf = (names) =>
  recorder((url) => {
    const prefix = url.searchParams.get("prefix") ?? "";
    const maxResults = Number(url.searchParams.get("maxResults"));
    const matching = names.filter((name) => name.startsWith(prefix)).sort();
    const page = matching.slice(0, maxResults);
    const body = {};
    if (page.length > 0) body.items = page.map((name) => ({ name }));
    if (matching.length > page.length) body.nextPageToken = "stub-page-token";
    return json(200, body);
  });

const listingOf = (status, body) => recorder(() => json(status, body));

describe("isEmptyPreviewStage", () => {
  const desired = desiredFor(12);
  const stage = desired.environment_id;

  test("lists only the exact stage folder, once, with one result and no delimiter", async () => {
    const { calls, request } = listingOf(200, {});
    assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), true);
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url.origin, "https://storage.googleapis.com");
    assert.equal(url.pathname, `/storage/v1/b/${bucket}/o`);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      prefix: `${stack}/${stage}/`,
      maxResults: "1",
      fields: "items(name),nextPageToken",
    });
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
  });

  test("shares the stage key layout", () => {
    assert.equal(previewStagePrefix(stage), `${stack}/${stage}/`);
    assert.ok(previewStateKey(stage, "__lease__").startsWith(previewStagePrefix(stage)));
  });

  test("keeps each stack's folder for the same stage apart", () => {
    assert.equal(previewStackPrefix(stack, stage), previewStagePrefix(stage));
    const other = previewStackPrefix("StubOtherStack", stage);
    assert.equal(other, `StubOtherStack/${stage}/`);
    assert.ok(!other.startsWith(previewStagePrefix(stage)) && !previewStagePrefix(stage).startsWith(other));
  });

  test("reads Google's omitted and explicit empty listings as empty", async () => {
    for (const body of [{}, { items: [] }]) {
      const { request } = listingOf(200, body);
      assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), true, JSON.stringify(body));
    }
  });

  test("ignores sibling stages whose names extend this stage's id", async () => {
    const sibling = desiredFor(123).environment_id;
    assert.ok(sibling.startsWith(stage));
    const names = [
      previewStateKey(sibling, "__lease__"),
      previewStateKey(sibling, "api"),
      `${stack}/${sibling}/nested/row.json`,
      `${stack}/${stage}`,
      `${stack}-other/${stage}/api.json`,
    ];
    const { request } = bucketOf(names);
    assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), true);
    // The sibling itself is not empty.
    assert.equal(
      await isEmptyPreviewStage({ desired: desiredFor(123), accessToken, request: bucketOf(names).request }),
      false
    );
  });

  test("reads any object in the stage as not empty", async () => {
    for (const name of [
      previewStateKey(stage, "__lease__"),
      previewStateKey(stage, "api"),
      `${stack}/${stage}/nested/deeper/row.json`,
      `${stack}/${stage}/`,
    ]) {
      const { request } = bucketOf([name]);
      assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), false, name);
    }
  });

  test("reads continuations, stray fields and malformed listings as not empty", async () => {
    for (const body of [
      { nextPageToken: "stub-page-token" },
      { items: [], nextPageToken: "stub-page-token" },
      { items: [{ name: "stub" }] },
      { items: [{}] },
      { items: null },
      { items: {} },
      { items: "" },
      { kind: "storage#objects" },
      { items: [], kind: "storage#objects" },
      { prefixes: [] },
      { nextPageToken: "" },
      [],
      null,
      "",
      0,
    ]) {
      const { request } = listingOf(200, body);
      assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), false, JSON.stringify(body));
    }
  });

  test("reads any non-200 answer as not empty", async () => {
    for (const status of [201, 204, 400, 401, 403, 404, 429, 500, 503]) {
      const { request } = recorder(() =>
        status === 204 ? new Response(null, { status }) : json(status, {})
      );
      assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), false, String(status));
    }
  });

  test("reads unreadable transport as not empty and never throws", async () => {
    const answers = [
      () => {
        throw new Error("stub network failure");
      },
      () => Promise.reject(new Error("stub rejection")),
      () => undefined,
      () => ({ status: 200, json: async () => ({}) }),
      () => new Response("not json", { status: 200 }),
      () => new Response("", { status: 200 }),
      () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
      () => {
        const response = json(200, {});
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      },
      () => new Response(`{"items":[],"pad":"${"x".repeat(1024 * 1024)}"}`, { status: 200 }),
    ];
    for (const answer of answers) {
      const { request } = recorder(answer);
      assert.equal(await isEmptyPreviewStage({ desired, accessToken, request }), false);
    }
  });

  test("refuses non-canonical inputs without any read", async () => {
    const tampered = (change) => {
      const copy = structuredClone(desired);
      change(copy);
      return copy;
    };
    const inputs = [
      undefined,
      {},
      { desired: undefined, accessToken },
      { desired: null, accessToken },
      { desired: {}, accessToken },
      { desired, accessToken: undefined },
      { desired, accessToken: "" },
      { desired, accessToken: "has space" },
      { desired, accessToken: 42 },
      { desired, accessToken, request: "not a function" },
      { desired, accessToken, request: undefined },
      { desired: tampered((d) => (d.resources.state.stage = desiredFor(123).environment_id)), accessToken },
      { desired: tampered((d) => (d.resources.state.bucket = "stub-other-bucket")), accessToken },
      { desired: tampered((d) => (d.resources.state.stack = "StubOtherStack")), accessToken },
      { desired: tampered((d) => (d.resources.project = "stub-other-project")), accessToken },
      { desired: tampered((d) => (d.environment_id = desiredFor(123).environment_id)), accessToken },
    ];
    for (const input of inputs) {
      const { calls, request } = listingOf(200, {});
      const withRequest =
        input === undefined || "request" in input ? input : { ...input, request };
      assert.equal(await isEmptyPreviewStage(withRequest), false);
      assert.equal(calls.length, 0);
    }
  });

  test("never throws on hostile desired values", async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("stub hostile getter");
        },
      }
    );
    const { calls, request } = listingOf(200, {});
    assert.equal(await isEmptyPreviewStage(null), false);
    assert.equal(await isEmptyPreviewStage(hostile), false);
    assert.equal(await isEmptyPreviewStage({ desired: hostile, accessToken, request }), false);
    assert.equal(calls.length, 0);
  });
});

describe("observePreviewStage", () => {
  const desired = desiredFor(12);
  const stage = desired.environment_id;
  const prefix = `${stack}/${stage}/`;
  const observe = (request, input = desired) => observePreviewStage({ desired: input, accessToken, request });

  test("makes the same single metadata listing as the empty check", async () => {
    const { calls, request } = bucketOf([previewStateKey(stage, "api")]);
    assert.equal(await observe(request), "present");
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url.pathname, `/storage/v1/b/${bucket}/o`);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      prefix,
      maxResults: "1",
      fields: "items(name),nextPageToken",
    });
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
  });

  test("reads Google's omitted and explicit empty listings as absent", async () => {
    for (const body of [{}, { items: [] }]) {
      assert.equal(await observe(listingOf(200, body).request), "absent", JSON.stringify(body));
    }
  });

  test("reads one object in the stage folder as present, with or without a continuation", async () => {
    for (const name of [
      previewStateKey(stage, "__lease__"),
      previewStateKey(stage, "api"),
      `${prefix}nested/deeper/row.json`,
      prefix,
    ]) {
      assert.equal(await observe(listingOf(200, { items: [{ name }] }).request), "present", name);
      assert.equal(
        await observe(listingOf(200, { items: [{ name }], nextPageToken: "stub-page-token" }).request),
        "present",
        name
      );
    }
  });

  test("paginates through the fake bucket as present on the first page", async () => {
    const names = [previewStateKey(stage, "__lease__"), previewStateKey(stage, "api"), `${prefix}nested/row.json`];
    const { calls, request } = bucketOf(names);
    assert.equal(await observe(request), "present");
    assert.equal(calls.length, 1);
  });

  test("keeps PR 12 and PR 123 apart", async () => {
    const sibling = desiredFor(123);
    assert.ok(sibling.environment_id.startsWith(stage));
    const siblingOnly = [previewStateKey(sibling.environment_id, "__lease__"), `${stack}/${stage}`];
    assert.equal(await observe(bucketOf(siblingOnly).request), "absent");
    assert.equal(await observe(bucketOf(siblingOnly).request, sibling), "present");
    const ownOnly = [previewStateKey(stage, "api")];
    assert.equal(await observe(bucketOf(ownOnly).request), "present");
    assert.equal(await observe(bucketOf(ownOnly).request, sibling), "absent");
    // A listing that leaks a sibling's object is out of scope, never present.
    const leaked = { items: [{ name: previewStateKey(sibling.environment_id, "api") }] };
    assert.equal(await observe(listingOf(200, leaked).request), "unknown");
  });

  test("reads malformed, out-of-scope and extra-key listings as unknown", async () => {
    for (const body of [
      { nextPageToken: "stub-page-token" },
      { items: [], nextPageToken: "stub-page-token" },
      { items: [{ name: prefix }], nextPageToken: "" },
      { items: [{ name: prefix }], nextPageToken: 1 },
      { items: [{ name: prefix }], nextPageToken: null },
      { items: [{ name: prefix }, { name: `${prefix}api.json` }] },
      { items: [{ name: prefix, generation: "1" }] },
      { items: [{ name: prefix }], kind: "storage#objects" },
      { items: [{ name: prefix }], prefixes: [] },
      { items: [{ name: `${stack}/${stage}` }] },
      { items: [{ name: `${stack}-other/${stage}/api.json` }] },
      { items: [{ name: "stub" }] },
      { items: [{ name: "" }] },
      { items: [{ name: 1 }] },
      { items: [{}] },
      { items: [null] },
      { items: [[prefix]] },
      { items: [prefix] },
      { items: null },
      { items: {} },
      { items: "" },
      { kind: "storage#objects" },
      { items: [], kind: "storage#objects" },
      { prefixes: [] },
      { nextPageToken: "" },
      [],
      null,
      "",
      0,
    ]) {
      assert.equal(await observe(listingOf(200, body).request), "unknown", JSON.stringify(body));
    }
  });

  test("reads failed reads as unknown and never throws", async () => {
    for (const status of [201, 204, 400, 401, 403, 404, 429, 500, 503]) {
      const { request } = recorder(() => (status === 204 ? new Response(null, { status }) : json(status, {})));
      assert.equal(await observe(request), "unknown", String(status));
    }
    for (const answer of [
      () => {
        throw new Error("stub network failure");
      },
      () => Promise.reject(new Error("stub rejection")),
      () => undefined,
      () => new Response("not json", { status: 200 }),
      () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
    ]) {
      assert.equal(await observe(recorder(answer).request), "unknown");
    }
  });

  test("refuses invalid input without any read", async () => {
    const { calls, request } = listingOf(200, {});
    for (const input of [
      undefined,
      null,
      {},
      { desired, accessToken: "", request },
      { desired, accessToken, request: "not a function" },
      { desired: desiredFor(123), accessToken: "has space", request },
    ]) {
      assert.equal(await observePreviewStage(input), "unknown");
    }
    assert.equal(calls.length, 0);
  });
});

describe("observePreviewRecordStage", () => {
  const desired = desiredFor(12);
  const stage = desired.environment_id;
  const prefix = `${recordStack}/${stage}/`;
  const observe = (request, input = desired) => observePreviewRecordStage({ desired: input, accessToken, request });

  test("lists only the record stack's folder for the canonical stage, once", async () => {
    const { calls, request } = bucketOf([previewRecordStateKey(stage, "deployment-record")]);
    assert.equal(await observe(request), "present");
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url.pathname, `/storage/v1/b/${bucket}/o`);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      prefix,
      maxResults: "1",
      fields: "items(name),nextPageToken",
    });
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
  });

  test("reads a record row, its lease or a nested key as present", async () => {
    for (const name of [
      previewRecordStateKey(stage, "__lease__"),
      previewRecordStateKey(stage, "deployment-record"),
      `${prefix}nested/deeper/row.json`,
      prefix,
    ]) {
      assert.equal(await observe(bucketOf([name]).request), "present", name);
    }
  });

  test("keeps the environment stack, sibling PRs and other stacks out of the record folder", async () => {
    const sibling = desiredFor(123);
    const names = [
      previewStateKey(stage, "api"),
      previewStateKey(stage, "__lease__"),
      previewRecordStateKey(sibling.environment_id, "deployment-record"),
      `${recordStack}/${stage}`,
      `${recordStack}-other/${stage}/row.json`,
    ];
    assert.equal(await observe(bucketOf(names).request), "absent");
    assert.equal(await observe(bucketOf(names).request, sibling), "present");
    assert.equal(await observePreviewStage({ desired, accessToken, request: bucketOf(names).request }), "present");
  });

  test("reads a leaked foreign key, malformed listing or failed read as unknown", async () => {
    for (const body of [
      { items: [{ name: previewStateKey(stage, "api") }] },
      { items: [{ name: previewRecordStateKey(desiredFor(123).environment_id, "row") }] },
      { items: [{ name: prefix }, { name: `${prefix}row.json` }] },
      { items: [], nextPageToken: "stub-page-token" },
      { items: [{ name: prefix }], kind: "storage#objects" },
      { items: null },
      null,
    ]) {
      assert.equal(await observe(listingOf(200, body).request), "unknown", JSON.stringify(body));
    }
    for (const status of [403, 404, 500]) {
      assert.equal(await observe(listingOf(status, {}).request), "unknown", String(status));
    }
    assert.equal(await observe(recorder(() => { throw new Error("stub network failure"); }).request), "unknown");
  });

  test("derives the folder only from the canonical environment and refuses anything else unread", async () => {
    const tampered = (change) => {
      const copy = structuredClone(desired);
      change(copy);
      return copy;
    };
    const { calls, request } = listingOf(200, {});
    for (const input of [
      undefined,
      null,
      {},
      { desired, accessToken: "", request },
      { desired: tampered((d) => (d.resources.state.stack = recordStack)), accessToken, request },
      { desired: tampered((d) => (d.resources.state.stage = desiredFor(123).environment_id)), accessToken, request },
      { desired: tampered((d) => (d.resources.state.bucket = "stub-other-bucket")), accessToken, request },
    ]) {
      assert.equal(await observePreviewRecordStage(input), "unknown");
    }
    assert.equal(calls.length, 0);
  });
});

describe("observePreviewStages", () => {
  const desired = desiredFor(12);
  const stage = desired.environment_id;

  test("lists the environment folder, then the record folder, once each", async () => {
    const { calls, request } = bucketOf([previewRecordStateKey(stage, "deployment-record")]);
    assert.deepEqual(await observePreviewStages({ desired, accessToken, request }), {
      environment: "absent", record: "present",
    });
    assert.deepEqual(calls.map(({ url }) => url.searchParams.get("prefix")), [
      `${stack}/${stage}/`, `${recordStack}/${stage}/`,
    ]);
  });

  test("reports each folder independently and never throws", async () => {
    assert.deepEqual(await observePreviewStages({ desired, accessToken, request: bucketOf([previewStateKey(stage, "api")]).request }), {
      environment: "present", record: "absent",
    });
    assert.deepEqual(await observePreviewStages(null), { environment: "unknown", record: "unknown" });
  });
});

describe("isEmptyPreviewStages", () => {
  const desired = desiredFor(12);
  const stage = desired.environment_id;
  const empty = (request, input = desired) => isEmptyPreviewStages({ desired: input, accessToken, request });

  test("needs two agreeing absent listings of both folders", async () => {
    const { calls, request } = bucketOf([
      previewStateKey(desiredFor(123).environment_id, "api"),
      previewRecordStateKey(desiredFor(123).environment_id, "deployment-record"),
    ]);
    assert.equal(await empty(request), true);
    assert.deepEqual(calls.map(({ url }) => url.searchParams.get("prefix")), [
      `${stack}/${stage}/`, `${recordStack}/${stage}/`, `${stack}/${stage}/`, `${recordStack}/${stage}/`,
    ]);
  });

  test("a record row, lease or nested key alone is never empty", async () => {
    for (const name of [
      previewRecordStateKey(stage, "deployment-record"),
      previewRecordStateKey(stage, "__lease__"),
      `${recordStack}/${stage}/nested/row.json`,
      previewStateKey(stage, "__lease__"),
    ]) {
      assert.equal(await empty(bucketOf([name]).request), false, name);
    }
  });

  test("any failed, forged or partial listing of either folder is never empty", async () => {
    for (let failing = 1; failing <= 4; failing++) {
      for (const answer of [
        () => json(403, {}),
        () => json(200, { items: [], nextPageToken: "stub-page-token" }),
        () => json(200, { items: [{ name: previewStateKey(desiredFor(123).environment_id, "api") }] }),
        () => json(200, { kind: "storage#objects" }),
        () => { throw new Error("stub network failure"); },
      ]) {
        let count = 0;
        const { request } = recorder(() => (++count === failing ? answer() : json(200, {})));
        assert.equal(await empty(request), false, `listing ${failing}`);
      }
    }
  });

  test("a key appearing or disappearing between the listings is never empty", async () => {
    // Listings alternate environment, record, environment, record. A change
    // between a folder's two listings is drift that either round must catch.
    for (const [key, between] of [
      [previewStateKey(stage, "api"), [1, 2]],
      [previewRecordStateKey(stage, "deployment-record"), [2, 3]],
    ]) {
      for (const changeAt of between) {
        for (const appears of [true, false]) {
          const names = appears ? [] : [key];
          const { request: list } = bucketOf(names);
          let count = 0;
          const request = async (url, init) => {
            const answer = await list(url, init);
            if (++count === changeAt) {
              if (appears) names.push(key);
              else names.length = 0;
            }
            return answer;
          };
          assert.equal(await empty(request), false, `${key} ${changeAt} ${appears}`);
        }
      }
    }
  });

  test("refuses invalid input without any read", async () => {
    const { calls, request } = listingOf(200, {});
    for (const input of [undefined, null, {}, { desired, accessToken: "", request }]) {
      assert.equal(await isEmptyPreviewStages(input), false);
    }
    assert.equal(calls.length, 0);
  });
});
