import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyApprovalContinuity } from "./approval-continuity.mjs";
import { approvalRecordBytes, approvalRecordKey } from "./approval-record.mjs";
import { approvalStorage } from "./approval-storage.test-utils.mjs";

// A synthetic sandbox bucket holding versions of the approval ledger. Every
// value is a stub; nothing here reaches Google.
const accessToken = "stub-access-token";
const repositoryId = "1015951989";
const bucket = previewEnvironmentState.bucket;
const bucketUrl = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const objectUrl = `${bucketUrl}/o/${encodeURIComponent(approvalRecordKey)}`;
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

const own = approval(41);
const sibling = approval(42);
const ledger = (...approvals) => approvalRecordBytes(approvals);

/**
 * The approval ledger in a versioned bucket. `respond(kind, url, count)` may
 * answer a request itself; `before(kind, url, count)` may change the world
 * first. Kinds: bucket, metadata, current, version, list, soft-deleted.
 */
const world = ({ respond, before } = {}) => {
  const storage = approvalStorage({ bucket, key: approvalRecordKey });
  const calls = [];
  const counts = {};
  const request = async (input, init) => {
    assert.equal(typeof input, "string");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    calls.push(input);
    const url = new URL(input);
    const path = url.origin + url.pathname;
    const kind =
      path === bucketUrl ? "bucket"
      : path === `${bucketUrl}/o` ? (url.searchParams.get("softDeleted") === "true" ? "soft-deleted" : "list")
      : path === objectUrl && url.searchParams.get("alt") !== "media" ? "metadata"
      : path === objectUrl && url.searchParams.has("generation") ? "version"
      : path === objectUrl ? "current"
      : undefined;
    assert.ok(kind, `unexpected request ${input}`);
    counts[kind] = (counts[kind] ?? 0) + 1;
    before?.(kind, url, counts[kind], storage);
    const answer = respond?.(kind, url, counts[kind], storage);
    if (answer) return answer;
    if (kind === "bucket") return Response.json({ name: bucket, projectNumber: "759037106024" });
    if (kind === "list" || kind === "soft-deleted") return storage.listing(url);
    return storage.object(url);
  };
  return { storage, request, calls, counts };
};

const verify = (sandbox, overrides = {}) =>
  verifyApprovalContinuity({
    approval: { ...own },
    fromGeneration: sandbox.from,
    toGeneration: sandbox.to,
    accessToken,
    request: sandbox.request,
    ...overrides,
  });

/** A ledger whose history is `records`; `from` and `to` name two versions by index. */
const history = (records, { from = 0, to = records.length - 1, generations = [], ...hooks } = {}) => {
  const sandbox = world(hooks);
  const versions = records.map((bytes, index) => sandbox.storage.put(bytes, generations[index]));
  return Object.assign(sandbox, { versions, from: versions[from].generation, to: versions[to].generation });
};

const listed = (sandbox) => sandbox.calls.filter((call) => new URL(call).pathname.endsWith("/o"));

let output;
beforeEach(() => {
  output = [];
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    const original = console[method];
    console[method] = (...args) => output.push(args);
    console[method].restore = () => { console[method] = original; };
  }
});
afterEach(() => {
  for (const method of ["log", "info", "warn", "error", "debug"]) console[method].restore();
  assert.deepEqual(output, [], "continuity never logs");
});

describe("verifyApprovalContinuity accepts", () => {
  test("an unchanged generation that still holds the exact approval, read twice", async () => {
    const sandbox = history([ledger(own)]);
    assert.equal(await verify(sandbox), true);
    assert.equal(sandbox.counts.current, 2);
    assert.equal(sandbox.counts.list, undefined, "one generation needs no history");
  });

  test("an uninterrupted trail through unrelated edits and same-commit siblings", async () => {
    const sameCommit = approval(43, { head_sha: own.head_sha });
    const sandbox = history(
      [ledger(), ledger(sibling), ledger(own, sibling), ledger(own), ledger(own, sameCommit), ledger(sameCommit, own, sibling)],
      { from: 2 }
    );
    assert.equal(await verify(sandbox), true);
    // Two complete listings, each with an empty soft-deleted history, and one
    // pinned read per trail generation from the original through the current.
    assert.equal(sandbox.counts.list, 2);
    assert.equal(sandbox.counts["soft-deleted"], 2);
    const pinned = sandbox.calls.filter((call) => new URL(call).searchParams.has("generation"));
    assert.deepEqual(pinned, sandbox.versions.slice(2).map(({ generation }) =>
      `${objectUrl}?${new URLSearchParams({ alt: "media", generation, ifGenerationMatch: generation })}`));
    const listUrl = (flag) =>
      `${bucketUrl}/o?${new URLSearchParams({
        prefix: approvalRecordKey,
        [flag]: "true",
        maxResults: "1000",
        projection: "noAcl",
        fields: "items(bucket,name,generation,timeCreated,timeDeleted),nextPageToken",
      })}`;
    assert.deepEqual(listed(sandbox), [listUrl("versions"), listUrl("softDeleted"), listUrl("versions"), listUrl("softDeleted")]);
  });

  test("generation IDs that do not grow with time; only provider times order the trail", async () => {
    const sandbox = history([ledger(own), ledger(own, sibling), ledger(own)], {
      generations: ["1700000000000009", "1700000000000003", "1700000000000005"],
    });
    assert.equal(await verify(sandbox), true);
  });

  test("same-millisecond puts still form an ordered trail without future instants", async () => {
    const sandbox = world();
    const first = sandbox.storage.put(ledger(own));
    const second = sandbox.storage.put(ledger(own, sibling));
    assert.equal(first.timeDeleted, second.timeCreated);
    assert.ok(Date.parse(second.timeCreated) > Date.parse(first.timeCreated));
    assert.ok(Date.parse(second.timeCreated) <= Date.now());
    assert.equal(await verify(Object.assign(sandbox, { from: first.generation, to: second.generation })), true);
  });

  test("provider instants with sub-millisecond precision that name the same instant", async () => {
    const sandbox = history([ledger(own), ledger(own, sibling)]);
    sandbox.versions[0].timeDeleted = "2026-01-01T00:00:00.001000Z";
    sandbox.versions[1].timeCreated = "2026-01-01T00:00:00.001Z";
    assert.equal(await verify(sandbox), true);
  });
});

describe("verifyApprovalContinuity refuses", () => {
  const refuses = async (sandbox, overrides) => assert.equal(await verify(sandbox, overrides), false);

  test("a current ledger at another generation (stale ledger)", async () => {
    const sandbox = history([ledger(own), ledger(own), ledger(own)], { to: 1 });
    await refuses(sandbox);
    await refuses(Object.assign(history([ledger(own), ledger(own)]), { to: "1700000000000099" }));
  });

  test("a current ledger without the exact approval, before or after the proof", async () => {
    await refuses(history([ledger(sibling)]));
    await refuses(history([ledger(own)]), { approval: approval(41, { vercel_deployment_id: "dpl_other" }) });
    await refuses(history([ledger(approval(41, { head_sha: sha("b") }))]));
    const late = history([ledger(own), ledger(own, sibling)], {
      before: (kind, _url, count, storage) => { if (kind === "metadata" && count === 2) storage.put(ledger(sibling)); },
    });
    await refuses(late);
  });

  test("an approval that disappears and is added again", async () => {
    await refuses(history([ledger(own), ledger(sibling), ledger(own, sibling)]));
    await refuses(history([ledger(own), ledger(), ledger(own)]));
  });

  test("an approval that drifts and is restored, even on the same commit", async () => {
    await refuses(history([ledger(own), ledger(approval(41, { neon_branch_id: "br-other" })), ledger(own)]));
    await refuses(history([ledger(own), ledger(approval(41, { head_ref: "feat/renamed" })), ledger(own)]));
    await refuses(history([ledger(approval(41, { vercel_deployment_id: "dpl_old" })), ledger(own)]));
  });

  test("an original generation missing from the listing", async () => {
    const sandbox = history([ledger(own), ledger(own)]);
    sandbox.storage.versions.splice(0, 1);
    await refuses(sandbox);
    await refuses(Object.assign(history([ledger(own), ledger(own)]), { from: "1700000000000077" }));
  });

  test("a listed generation whose bytes cannot be read at that generation", async () => {
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind, url) => kind === "version" && url.searchParams.get("generation") === "1700000000000001"
        ? Response.json({ error: { code: 404 } }, { status: 404 }) : undefined,
    }));
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind, url) => kind === "version"
        ? new Response(ledger(own), { headers: { "x-goog-generation": `${url.searchParams.get("generation")}0` } }) : undefined,
    }));
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind) => kind === "version" ? new Response(ledger(own)) : undefined,
    }));
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind, url) => kind === "version"
        ? new Response(ledger(own), { headers: { "x-goog-generation": url.searchParams.get("generation"), "x-goog-stored-content-encoding": "gzip" } })
        : undefined,
    }));
  });

  test("a trail version whose bytes are oversized or not a complete unique ledger", async () => {
    const duplicate = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: repositoryId, approvals: [own, own] });
    const sharedBranch = JSON.stringify({
      schema: "workspace-preview-approvals/v1", repository_id: repositoryId,
      approvals: [own, approval(42, { neon_branch_id: own.neon_branch_id })],
    });
    const extraField = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: repositoryId, approvals: [own], note: "x" });
    const extraRowField = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: repositoryId, approvals: [{ ...own, extra: "x" }] });
    const oversized = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: repositoryId, approvals: [own], pad: "x".repeat(300 * 1024) });
    for (const bytes of [duplicate, sharedBranch, extraField, extraRowField, oversized, "not json", ""]) {
      await refuses(history([ledger(own), bytes, ledger(own)]));
    }
  });

  test("a gap, overlap or tie between consecutive provider times", async () => {
    const gap = history([ledger(own), ledger(own)]);
    gap.versions[1].timeCreated = "2026-01-01T00:00:00.001500Z";
    await refuses(gap);
    const overlap = history([ledger(own), ledger(own)]);
    overlap.versions[0].timeDeleted = "2026-01-01T00:00:00.002Z";
    await refuses(overlap);
    const tie = history([ledger(own), ledger(own), ledger(own)]);
    tie.versions[1].timeCreated = tie.versions[0].timeCreated;
    await refuses(tie);
    const empty = history([ledger(own), ledger(own), ledger(own)]);
    empty.versions[1].timeDeleted = empty.versions[1].timeCreated;
    empty.versions[2].timeCreated = empty.versions[1].timeCreated;
    await refuses(empty);
  });

  test("a gap or conflict earlier than the original never hides behind the trail", async () => {
    const conflict = history([ledger(), ledger(own), ledger(own)], { from: 1 });
    conflict.versions[0].timeDeleted = conflict.versions[2].timeCreated;
    await refuses(conflict);
  });

  test("conflicting versions: two live items, a live item with a deletion time, a noncurrent one without", async () => {
    const twoLive = history([ledger(own), ledger(own)]);
    delete twoLive.versions[0].timeDeleted;
    await refuses(twoLive);
    const deletedLive = history([ledger(own), ledger(own)]);
    deletedLive.versions[1].timeDeleted = "2026-01-01T00:00:00.005Z";
    await refuses(deletedLive);
    const duplicate = history([ledger(own), ledger(own)]);
    duplicate.storage.versions.push({ ...duplicate.versions[0] });
    await refuses(duplicate);
    // Two distinct versions that share one generation are ambiguous.
    await refuses(history([ledger(own), ledger(own), ledger(own)], {
      generations: ["1700000000000001", "1700000000000001", "1700000000000002"],
    }));
    const extra = history([ledger(own), ledger(own)]);
    extra.storage.versions.push({ generation: "1700000000000050", bytes: ledger(own), state: "noncurrent", timeCreated: "2026-01-01T00:00:00.000500Z", timeDeleted: "2026-01-01T00:00:00.000700Z" });
    await refuses(extra);
  });

  test("invalid or future provider instants and a deletion not after the creation", async () => {
    for (const [field, value] of [
      ["timeCreated", "2026-02-30T00:00:00.000Z"],
      ["timeCreated", "2026-01-01T00:00:00.000+00:00"],
      ["timeCreated", "2026-01-01 00:00:00Z"],
      ["timeCreated", 1767225600000],
      ["timeDeleted", "2026-01-01T00:00:00.0000000001Z"],
      ["timeDeleted", null],
    ]) {
      const sandbox = history([ledger(own), ledger(own)]);
      sandbox.versions[0][field] = value;
      if (field === "timeCreated") sandbox.versions[0].timeDeleted = sandbox.versions[1].timeCreated;
      await refuses(sandbox);
    }
    const future = history([ledger(own), ledger(own)]);
    const later = new Date(Date.now() + 60_000).toISOString();
    future.versions[0].timeDeleted = later;
    future.versions[1].timeCreated = later;
    await refuses(future);
    const backwards = history([ledger(own), ledger(own), ledger(own)]);
    backwards.versions[1].timeDeleted = backwards.versions[1].timeCreated;
    await refuses(backwards);
  });

  test("a paginated, truncated, soft-deleted, foreign or loosely shaped listing", async () => {
    const listing = (transform) => history([ledger(own), ledger(own, sibling), ledger(own)], {
      respond: (kind, url, _count, storage) => {
        if (kind !== "list") return undefined;
        return storage.listing(url).json().then((body) => Response.json(transform(body, url)));
      },
    });
    await refuses(listing((body) => ({ ...body, nextPageToken: "next" })));
    await refuses(listing((body) => ({ ...body, kind: "storage#objects" })));
    await refuses(listing((body) => ({ items: body.items.slice(1) })));
    // A full page may be truncated even when every listed version is sound.
    const full = Array.from({ length: 1000 }, (_, index) => String(1700000000100000 + index));
    const bytes = ledger(own);
    await refuses(history(full.map(() => bytes), { generations: full }));
    await refuses(listing((body) => ({ items: body.items.map((item, index) => index ? item : { ...item, bucket: "another-bucket" }) })));
    await refuses(listing((body) => ({ items: body.items.map((item, index) => index ? item : { ...item, name: `${approvalRecordKey}.bak` }) })));
    await refuses(listing((body) => ({ items: [...body.items, { ...body.items[0], name: `${approvalRecordKey}.bak`, generation: "1700000000000090" }] })));
    await refuses(listing((body) => ({ items: body.items.map((item, index) => index ? item : { ...item, size: "10" }) })));
    await refuses(listing((body) => ({ items: body.items.map((item, index) => index ? item : { ...item, generation: 1700000000000001 }) })));
    await refuses(listing((body) => ({ items: body.items.map((item, index) => index ? item : { ...item, generation: "01700000000000001" }) })));
    await refuses(listing(() => []));
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind) => kind === "list" ? new Response("{", { headers: { "content-type": "application/json" } }) : undefined,
    }));
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind) => kind === "list" ? Response.json({ error: { code: 403 } }, { status: 403 }) : undefined,
    }));
    const softDeleted = history([ledger(own), ledger(own, sibling), ledger(own)]);
    softDeleted.storage.versions.push({
      generation: "1700000000000070", bytes: ledger(sibling), state: "soft-deleted",
      timeCreated: "2025-12-01T00:00:00.000Z", timeDeleted: "2025-12-02T00:00:00.000Z",
    });
    await refuses(softDeleted);
  });

  test("a listing or ledger that changes while the proof runs", async () => {
    const at = (kind, count) => history([ledger(own), ledger(own, sibling)], {
      before: (other, _url, seen, storage) => {
        if (other === kind && seen === count) storage.put(ledger(own, sibling));
      },
    });
    // After the first current read, during the trail reads, between the two
    // listings and before the last current read.
    await refuses(at("list", 1));
    await refuses(at("version", 1));
    await refuses(at("version", 2));
    await refuses(at("list", 2));
    await refuses(at("metadata", 2));
    const retimed = history([ledger(own), ledger(own, sibling)], {
      before: (kind, _url, count, storage) => {
        if (kind === "list" && count === 2) storage.versions[0].timeCreated = "2025-12-31T00:00:00.000Z";
      },
    });
    await refuses(retimed);
  });

  test("inputs that are not exact plain own data", async () => {
    const sandbox = history([ledger(own), ledger(own)]);
    const base = { approval: { ...own }, fromGeneration: sandbox.from, toGeneration: sandbox.to, accessToken, request: sandbox.request };
    const getter = { ...own };
    Object.defineProperty(getter, "head_sha", { get: () => own.head_sha, enumerable: true });
    const inheriting = Object.assign(Object.create({ head_sha: own.head_sha }), { ...own, head_sha: undefined });
    delete inheriting.head_sha;
    class Row { constructor() { Object.assign(this, own); } }
    const hidden = { ...own };
    Object.defineProperty(hidden, "hidden", { value: "x", enumerable: false });
    const withSymbol = { ...own, [Symbol("extra")]: "x" };
    const inputGetter = { ...base };
    Object.defineProperty(inputGetter, "request", { get: () => sandbox.request, enumerable: true });
    for (const input of [
      undefined,
      null,
      [],
      { ...base, extra: true },
      (({ request, ...rest }) => rest)(base),
      inputGetter,
      { ...base, request: undefined },
      { ...base, request: "fetch" },
      { ...base, accessToken: "" },
      { ...base, accessToken: undefined },
      { ...base, fromGeneration: Number(sandbox.from) },
      { ...base, toGeneration: Number(sandbox.to) },
      { ...base, fromGeneration: "0" },
      { ...base, toGeneration: ` ${sandbox.to}` },
      { ...base, approval: undefined },
      { ...base, approval: getter },
      { ...base, approval: inheriting },
      { ...base, approval: new Row() },
      { ...base, approval: hidden },
      { ...base, approval: withSymbol },
      { ...base, approval: { ...own, extra: "x" } },
      { ...base, approval: { ...own, repository_id: "1" } },
      { ...base, approval: { ...own, pr_number: 41 } },
      { ...base, approval: { ...own, head_ref: "refs/heads/feat" } },
    ]) {
      assert.equal(await verifyApprovalContinuity(input), false);
    }
    assert.deepEqual(sandbox.calls, [], "invalid input never reaches the transport");
  });

  test("a transport that throws, rejects or answers without a Response", async () => {
    for (const request of [
      () => { throw new Error("secret transport detail"); },
      async () => { throw new Error("secret transport detail"); },
      async () => ({ status: 200, json: async () => ({}) }),
    ]) {
      const sandbox = history([ledger(own), ledger(own)]);
      assert.equal(await verify(sandbox, { request }), false);
    }
    let thrown = 0;
    const sandbox = history([ledger(own), ledger(own)]);
    const flaky = async (url, init) => {
      if (new URL(url).searchParams.has("generation") && thrown++ === 0) throw new Error("secret");
      return sandbox.request(url, init);
    };
    assert.equal(await verify(sandbox, { request: flaky }), false);
  });

  test("a foreign bucket", async () => {
    await refuses(history([ledger(own), ledger(own)], {
      respond: (kind) => kind === "bucket" ? Response.json({ name: bucket, projectNumber: "1" }) : undefined,
    }));
  });
});
