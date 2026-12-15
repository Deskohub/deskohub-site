import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey, approvalRecordSchema, readPreviewApprovals } from "./approval-record.mjs";
import { buildRecordKey } from "./build-record.mjs";

// A synthetic Cloud Storage. Every value is a stub; nothing here reaches a
// real bucket or provider.
const accessToken = "stub-access-token";
const repositoryId = "1015951989";
const bucket = previewEnvironmentState.bucket;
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

const recordOf = (approvals, overrides = {}) => ({
  schema: approvalRecordSchema,
  repository_id: repositoryId,
  approvals,
  ...overrides,
});

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const notFound = () => json(404, { error: { code: 404, status: "NOT_FOUND" } });

/** One bucket holding at most the approval record; hooks move it between reads. */
const world = ({ record, generation = "1700000000000001", ...hooks } = {}) => {
  const base = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
  const state = { generation, record };
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    const parsed = new URL(url);
    const path = `${parsed.origin}${parsed.pathname}`;
    if (path === base) {
      return hooks.bucket?.() ?? json(200, { name: bucket, projectNumber: "759037106024" });
    }
    if (path === `${base}/o/${encodeURIComponent(approvalRecordKey)}`) {
      if (parsed.searchParams.get("alt") === "media") {
        if (hooks.media) return hooks.media(parsed, state);
        if (state.record === undefined) return notFound();
        if (parsed.searchParams.get("ifGenerationMatch") !== state.generation) {
          return json(412, { error: { code: 412 } });
        }
        return json(200, state.record, { "x-goog-generation": state.generation });
      }
      const response = hooks.metadata?.(state);
      if (state.record === undefined) return notFound();
      return response ?? json(200, { bucket, name: approvalRecordKey, generation: state.generation });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { request, calls, state };
};

const read = (request, overrides = {}) => readPreviewApprovals({ accessToken, request, ...overrides });

describe("approvalRecordKey", () => {
  test("names one repository-wide object outside every stack and build record", () => {
    assert.equal(approvalRecordKey, `preview-approvals/v1/${repositoryId}.json`);
    assert.ok(!approvalRecordKey.startsWith(`${previewEnvironmentState.stack}/`));
    assert.ok(!approvalRecordKey.startsWith(buildRecordKey(
      desiredPreviewEnvironment({
        repository_id: Number(repositoryId),
        pr_number: 42,
        head_sha: sha("a"),
        head_ref: "feat/pr-42",
      }).environment_id
    ).split("/")[0]));
  });
});

describe("readPreviewApprovals", () => {
  test("reads the complete set pinned to the live generation", async () => {
    const rows = [approval(42), approval(43, { head_sha: sha("b") })];
    const { request, calls } = world({ record: recordOf(rows) });
    assert.deepEqual(await read(request), rows);
    assert.equal(calls.length, 3);
    const media = new URL(calls[2].url);
    assert.equal(media.searchParams.get("ifGenerationMatch"), "1700000000000001");
    assert.ok(calls.every(({ init }) => init.headers.Authorization === `Bearer ${accessToken}`));
  });

  test("reads an explicitly empty set", async () => {
    const { request } = world({ record: recordOf([]) });
    assert.deepEqual(await read(request), []);
  });

  test("returns fresh copies the caller cannot share with the store", async () => {
    const { request, state } = world({ record: recordOf([approval(42)]) });
    const first = await read(request);
    first[0].pr_number = "99";
    first.push(approval(7));
    assert.deepEqual(await read(request), [approval(42)]);
    assert.deepEqual(state.record.approvals, [approval(42)]);
  });

  test("reads afresh on every call", async () => {
    const { request, state, calls } = world({ record: recordOf([approval(42)]) });
    assert.deepEqual(await read(request), [approval(42)]);
    state.generation = "1700000000000002";
    state.record = recordOf([approval(43)]);
    assert.deepEqual(await read(request), [approval(43)]);
    state.record = undefined;
    assert.equal(await read(request), undefined);
    assert.equal(calls.length, 8);
  });

  test("never reads a missing record as an empty set", async () => {
    const { request } = world();
    assert.equal(await read(request), undefined);
  });

  test("requires an injected request and a well-formed credential", async () => {
    const { request, calls } = world({ record: recordOf([approval(42)]) });
    for (const overrides of [
      { request: undefined },
      { request: "fetch" },
      { accessToken: undefined },
      { accessToken: "" },
      { accessToken: "bad token" },
      { accessToken: 42 },
    ]) {
      assert.equal(await read(request, overrides), undefined);
    }
    assert.equal(await readPreviewApprovals(), undefined);
    assert.equal(calls.length, 0);
  });

  test("refuses a bucket outside the sandbox project", async () => {
    for (const response of [
      () => json(200, { name: bucket, projectNumber: "1" }),
      () => json(200, { name: "other", projectNumber: "759037106024" }),
      () => json(403, { error: { code: 403 } }),
      notFound,
    ]) {
      const { request, calls } = world({ record: recordOf([approval(42)]), bucket: response });
      assert.equal(await read(request), undefined);
      assert.equal(calls.length, 1);
    }
  });

  test("fails closed on transport failures, redirects and non-200 answers", async () => {
    for (const failure of [
      () => {
        throw new TypeError("network");
      },
      () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
      () => json(500, {}),
      () => json(429, {}),
      () => ({ status: 200 }),
    ]) {
      for (const hook of ["media", "metadata"]) {
        const { request } = world({ record: recordOf([approval(42)]), [hook]: failure });
        assert.equal(await read(request), undefined, hook);
      }
    }
  });

  test("accepts a record up to 256 KiB and refuses a larger one", async () => {
    const ref = (pr) => `feat/${String(pr).padStart(4, "0")}-${"x".repeat(150)}`;
    const rows = (count) => Array.from({ length: count }, (_, index) => approval(index + 1, { head_ref: ref(index + 1) }));
    const sized = (count) => JSON.stringify(recordOf(rows(count))).length;
    let count = 1;
    while (sized(count + 1) <= 256 * 1024) count += 1;
    const fits = world({ record: recordOf(rows(count)) });
    assert.equal((await read(fits.request))?.length, count);
    const over = world({ record: recordOf(rows(count + 1)) });
    assert.equal(await read(over.request), undefined);
  });

  test("refuses a record replaced between metadata and media reads", async () => {
    const replaced = world({
      record: recordOf([approval(42)]),
      metadata: (state) => {
        const response = json(200, { bucket, name: approvalRecordKey, generation: state.generation });
        // A concurrent writer replaces the object right after the metadata read.
        state.generation = "1700000000000002";
        state.record = recordOf([approval(43)]);
        return response;
      },
    });
    assert.equal(await read(replaced.request), undefined);

    for (const headers of [{ "x-goog-generation": "1700000000000002" }, {}]) {
      const { request } = world({
        record: recordOf([approval(42)]),
        media: (_, state) => json(200, state.record, headers),
      });
      assert.equal(await read(request), undefined);
    }
  });

  test("concurrent reads around a replacement never mix two versions", async () => {
    const before = recordOf([approval(42)]);
    const after = recordOf([approval(43)]);
    let replaced = false;
    const { request } = world({
      record: before,
      metadata: (state) => {
        const response = json(200, { bucket, name: approvalRecordKey, generation: state.generation });
        if (!replaced) {
          replaced = true;
          queueMicrotask(() => {
            state.generation = "1700000000000002";
            state.record = after;
          });
        }
        return response;
      },
    });
    const results = await Promise.all([read(request), read(request), read(request)]);
    for (const result of results) {
      assert.ok(
        result === undefined ||
          JSON.stringify(result) === JSON.stringify(before.approvals) ||
          JSON.stringify(result) === JSON.stringify(after.approvals),
        JSON.stringify(result)
      );
    }
    assert.deepEqual(await read(request), after.approvals);
  });

  test("refuses a foreign or malformed envelope", async () => {
    const base = recordOf([approval(42)]);
    const { approvals: _approvals, ...withoutApprovals } = base;
    const { schema: _schema, ...withoutSchema } = base;
    for (const record of [
      null,
      [],
      "approvals",
      withoutApprovals,
      withoutSchema,
      { ...base, extra: true },
      { ...base, schema: "workspace-preview-approvals/v2" },
      { ...base, repository_id: "1" },
      { ...base, repository_id: Number(repositoryId) },
      { ...base, approvals: null },
      { ...base, approvals: { 0: approval(42) } },
    ]) {
      const { request } = world({ record });
      assert.equal(await read(request), undefined, JSON.stringify(record));
    }
    for (const body of [
      "",
      "{",
      "\xff",
      "null",
      `${JSON.stringify(base)}x`,
      JSON.stringify(base).replace("{", '{"__proto__":{},'),
    ]) {
      const { request } = world({
        record: base,
        media: (_, state) => new Response(body, { status: 200, headers: { "x-goog-generation": state.generation } }),
      });
      assert.equal(await read(request), undefined, body);
    }
  });

  test("refuses the whole set for one malformed row", async () => {
    const { head_ref: _headRef, ...missingRef } = approval(43);
    const rows = [
      null,
      "42",
      [],
      {},
      missingRef,
      { ...approval(43), extra: "1" },
      approval(43, { repository_id: "1" }),
      approval(43, { repository_id: 1015951989 }),
      approval(43, { pr_number: 43 }),
      approval(43, { pr_number: "043" }),
      approval(43, { pr_number: "0" }),
      approval(43, { pr_number: "" }),
      approval(43, { head_sha: sha("A") }),
      approval(43, { head_sha: sha("a").slice(1) }),
      approval(43, { head_sha: null }),
      approval(43, { vercel_deployment_id: "prj_stub" }),
      approval(43, { neon_project_id: "Stub" }),
      approval(43, { neon_branch_id: "main" }),
      approval(43, { neon_branch_id: undefined }),
    ];
    for (const row of rows) {
      const { request } = world({ record: recordOf([approval(42), row]) });
      assert.equal(await read(request), undefined, JSON.stringify(row));
    }
  });

  test("refuses invalid and reserved head refs", async () => {
    for (const headRef of [
      "",
      "main",
      "HEAD",
      "e2e/nightly",
      "FETCH_HEAD",
      "refs/heads/feat",
      "-feat",
      "feat..x",
      "feat/",
      "feat.lock",
      "feat x",
      "feat@{1}",
      `f${"x".repeat(200)}`,
    ]) {
      const { request } = world({ record: recordOf([approval(42, { head_ref: headRef })]) });
      assert.equal(await read(request), undefined, headRef);
    }
  });

  test("refuses a PR, Git branch, deployment or Neon branch approved twice", async () => {
    for (const second of [
      approval(42, { head_ref: "feat/other", vercel_deployment_id: "dpl_other", neon_branch_id: "br-other" }),
      approval(43, { head_ref: "feat/pr-42" }),
      approval(43, { vercel_deployment_id: "dpl_stub42" }),
      approval(43, { neon_branch_id: "br-stub-42" }),
    ]) {
      const { request } = world({ record: recordOf([approval(42), second]) });
      assert.equal(await read(request), undefined, JSON.stringify(second));
    }
    // The same branch ID in another Neon project is a different branch.
    const { request } = world({
      record: recordOf([approval(42), approval(43, { neon_project_id: "other-project", neon_branch_id: "br-stub-42" })]),
    });
    assert.equal((await read(request))?.length, 2);
  });

  test("never leaks a credential or provider message", async () => {
    const { request } = world({
      record: recordOf([approval(42)]),
      media: () => json(500, { error: { message: `leak ${accessToken}` } }),
    });
    assert.equal(await read(request), undefined);
  });
});
