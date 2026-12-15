import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readClosedPreviewPr, readOpenPreviewPr } from "./preview-pr.mjs";
import { ownerId, repositoryId } from "./target.mjs";

// A synthetic repository. Every value is a stub; nothing here reaches GitHub.
const githubToken = "stub-github-token";
const api = "https://api.github.com/repos/Deskohub/deskohub-site";
const headRef = "feature/closed";
const headSha = "a".repeat(40);
const prUrl = `${api}/pulls/41`;
const openUrl = `${api}/pulls?state=open&head=Deskohub%3Afeature%2Fclosed&per_page=1`;

const desiredFor = (change = {}) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: 41,
    head_sha: headSha,
    head_ref: headRef,
    ...change,
  });
const desired = desiredFor();

const repo = (change = {}) => ({ id: repositoryId, owner: { id: ownerId }, ...change });
const prFor = (change = {}) => ({
  number: 41,
  state: "closed",
  closed_at: "2026-12-01T10:00:00Z",
  merged: true,
  merged_at: "2026-12-01T10:00:00Z",
  base: { ref: "main", repo: repo() },
  head: { ref: headRef, sha: headSha, repo: repo() },
  ...change,
});
const unmerged = (change = {}) => prFor({ merged: false, merged_at: null, ...change });

const json = (value, init = {}) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

/**
 * A stub GitHub. `prs` are the PR bodies served in order (the last repeats);
 * `open` is the open-list response. Records every call.
 */
const github = ({ prs = [prFor()], open = () => json([]) } = {}) => {
  const calls = [];
  let prReads = 0;
  const request = async (url, init) => {
    calls.push({ url, init });
    if (url === prUrl) {
      const next = prs[Math.min(prReads, prs.length - 1)];
      prReads += 1;
      return typeof next === "function" ? next() : json(next);
    }
    if (url === openUrl) return open();
    return new Response("{}", { status: 404 });
  };
  return { calls, request };
};

const readWith = (stub, input = {}) => readClosedPreviewPr({ desired, githubToken, request: stub.request, ...input });

describe("readClosedPreviewPr", () => {
  test("returns the closure of a merged PR after PR, open list and PR reads", async () => {
    const stub = github();
    assert.deepEqual(await readWith(stub), { closed_at: "2026-12-01T10:00:00Z", merged: true });
    assert.deepEqual(
      stub.calls.map(({ url }) => url),
      [prUrl, openUrl, prUrl],
    );
    for (const { init } of stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("returns the closure of an unmerged close", async () => {
    const stub = github({ prs: [unmerged()] });
    assert.deepEqual(await readWith(stub), { closed_at: "2026-12-01T10:00:00Z", merged: false });
  });

  test("returns exactly closed_at and merged, never other PR fields", async () => {
    const stub = github({ prs: [prFor({ title: "private", user: { login: "someone" } })] });
    const result = await readWith(stub);
    assert.deepEqual(Object.keys(result).sort(), ["closed_at", "merged"]);
  });

  test("refuses a non-canonical desired environment before any read", async () => {
    const cases = [
      undefined,
      {},
      { ...desired, environment_id: "wp-000000-41" },
      { ...desired, extra: true },
      { ...desired, branch: { ...desired.branch, lease_branch: "other" } },
    ];
    for (const value of cases) {
      const stub = github();
      assert.equal(await readWith(stub, { desired: value }), undefined);
      assert.equal(stub.calls.length, 0);
    }
  });

  test("refuses a reserved or malformed head ref before any read", async () => {
    for (const ref of ["HEAD", "FETCH_HEAD", "bad..ref", "trailing/", "with space"]) {
      const stub = github();
      let value;
      try {
        value = desiredFor({ head_ref: ref });
      } catch {
        continue;
      }
      assert.equal(await readWith(stub, { desired: value }), undefined, ref);
      assert.equal(stub.calls.length, 0, ref);
    }
  });

  test("requires an injected request and a well-formed token", async () => {
    assert.equal(await readClosedPreviewPr({ desired, githubToken }), undefined);
    assert.equal(await readClosedPreviewPr(), undefined);
    for (const token of [undefined, "", "bad token", 7]) {
      const stub = github();
      assert.equal(await readWith(stub, { githubToken: token }), undefined);
      assert.equal(stub.calls.length, 0);
    }
  });

  test("refuses a PR that does not prove the desired closure", async () => {
    const cases = {
      open: prFor({ state: "open", closed_at: null, merged: false, merged_at: null }),
      "other number": prFor({ number: 42 }),
      "string number": prFor({ number: "41" }),
      "invalid calendar date": prFor({ closed_at: "2026-02-31T12:00:00Z" }),
      "missing closed_at": prFor({ closed_at: null }),
      "invalid closed_at": prFor({ closed_at: "2026-13-45T99:00:00Z" }),
      "fractional closed_at": prFor({ closed_at: "2026-12-01T10:00:00.123Z" }),
      "offset closed_at": prFor({ closed_at: "2026-12-01T10:00:00+01:00" }),
      "merged without merged_at": prFor({ merged_at: null }),
      "merged_at without merged": prFor({ merged: false }),
      "missing merged": prFor({ merged: undefined }),
      "string merged": prFor({ merged: "true" }),
      "other base": prFor({ base: { ref: "release", repo: repo() } }),
      "fork base": prFor({ base: { ref: "main", repo: repo({ id: 1 }) } }),
      "base owner": prFor({ base: { ref: "main", repo: repo({ owner: { id: 1 } }) } }),
      "fork head": prFor({ head: { ref: headRef, sha: headSha, repo: repo({ id: 1 }) } }),
      "head owner": prFor({ head: { ref: headRef, sha: headSha, repo: repo({ owner: { id: 1 } }) } }),
      "deleted fork head": prFor({ head: { ref: headRef, sha: headSha, repo: null } }),
      "other head ref": prFor({ head: { ref: "feature/other", sha: headSha, repo: repo() } }),
      "other head sha": prFor({ head: { ref: headRef, sha: "b".repeat(40), repo: repo() } }),
      "missing head": prFor({ head: undefined }),
      array: [prFor()],
    };
    for (const [name, pr] of Object.entries(cases)) {
      const stub = github({ prs: [pr] });
      assert.equal(await readWith(stub), undefined, name);
      assert.deepEqual(stub.calls.map(({ url }) => url), [prUrl], name);
    }
  });

  test("refuses failed, redirected, oversized or malformed PR responses", async () => {
    const redirected = json(prFor());
    Object.defineProperty(redirected, "redirected", { value: true });
    const cases = {
      404: () => new Response("{}", { status: 404 }),
      500: () => new Response("{}", { status: 500 }),
      301: () => new Response(null, { status: 301, headers: { location: "https://example.test/" } }),
      redirected: () => redirected,
      "not json": () => json("{not json"),
      "invalid utf-8": () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      oversized: () => json(prFor(), { headers: { "content-length": String(2 * 1024 * 1024) } }),
      "oversized stream": () => json(JSON.stringify({ ...prFor(), pad: "x".repeat(1024 * 1024) })),
      "not a response": () => ({ status: 200, ok: true, json: async () => prFor() }),
      throws: () => {
        throw new Error(`leak ${githubToken}`);
      },
    };
    for (const [name, respond] of Object.entries(cases)) {
      const stub = github({ prs: [respond] });
      assert.equal(await readWith(stub), undefined, name);
    }
  });

  test("refuses while another open PR uses the same head branch", async () => {
    const stub = github({ open: () => json([{ number: 99, head: { ref: headRef } }]) });
    assert.equal(await readWith(stub), undefined);
    assert.deepEqual(stub.calls.map(({ url }) => url), [prUrl, openUrl]);
  });

  test("refuses a reused branch whose new open PR is the only list entry", async () => {
    const stub = github({ prs: [unmerged()], open: () => json([{}]) });
    assert.equal(await readWith(stub), undefined);
  });

  test("refuses a paginated or malformed open list", async () => {
    const cases = {
      ambiguous: () => json([], { headers: { link: "invalid" } }),
      paginated: () => json([], { headers: { link: `<${api}/pulls?page=2>; rel="next"` } }),
      object: () => json({ items: [] }),
      null: () => json(null),
      failed: () => new Response("[]", { status: 502 }),
      "not json": () => json("[,"),
    };
    for (const [name, open] of Object.entries(cases)) {
      const stub = github({ open });
      assert.equal(await readWith(stub), undefined, name);
    }
  });

  test("refuses a PR reopened, re-closed or moved during the check", async () => {
    const cases = {
      reopened: prFor({ state: "open", closed_at: null, merged: false, merged_at: null }),
      "closed again later": unmerged({ closed_at: "2026-12-02T10:00:00Z" }),
      "merged after reopen": prFor({ closed_at: "2026-12-01T10:00:00Z", merged: true }),
      "new head": unmerged({ head: { ref: headRef, sha: "c".repeat(40), repo: repo() } }),
      vanished: () => new Response("{}", { status: 404 }),
    };
    for (const [name, second] of Object.entries(cases)) {
      const stub = github({ prs: [unmerged(), second] });
      assert.equal(await readWith(stub), undefined, name);
      assert.equal(stub.calls.length, 3, name);
    }
  });

  test("keeps concurrent reads independent", async () => {
    const otherSha = "d".repeat(40);
    const other = desiredFor({ head_sha: otherSha });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const request = async (url) => {
      await gate;
      if (url === openUrl) return json([]);
      return json(unmerged({ head: { ref: headRef, sha: otherSha, repo: repo() } }));
    };
    const results = Promise.all([
      readClosedPreviewPr({ desired, githubToken, request }),
      readClosedPreviewPr({ desired: other, githubToken, request }),
    ]);
    release();
    assert.deepEqual(await results, [undefined, { closed_at: "2026-12-01T10:00:00Z", merged: false }]);
  });

  test("refuses when a concurrent open PR appears between the PR reads", async () => {
    let opened = false;
    const stub = github({
      prs: [
        () => {
          opened = true;
          return json(unmerged());
        },
      ],
      open: () => json(opened ? [{ number: 77 }] : []),
    });
    assert.equal(await readWith(stub), undefined);
  });

  test("never throws or leaks a provider value", async () => {
    const secret = "provider-secret-value";
    const stub = github({
      prs: [() => {
        throw new Error(secret);
      }],
    });
    const result = await readWith(stub);
    assert.equal(result, undefined);
    assert.ok(!JSON.stringify(result ?? null).includes(secret));
  });
});

describe("readOpenPreviewPr", () => {
  const openPr = (change = {}) =>
    prFor({ state: "open", closed_at: null, merged: false, merged_at: null, ...change });
  // The list endpoint omits `merged`.
  const listed = (change = {}) => {
    const { merged: _merged, ...pr } = openPr(change);
    return pr;
  };
  const openGithub = ({ prs = [openPr()], open = () => json([listed()]) } = {}) => github({ prs, open });
  const readOpenWith = (stub, input = {}) =>
    readOpenPreviewPr({ desired, githubToken, request: stub.request, ...input });

  test("returns true after PR, open list and PR reads agree", async () => {
    const stub = openGithub();
    assert.equal(await readOpenWith(stub), true);
    assert.deepEqual(
      stub.calls.map(({ url }) => url),
      [prUrl, openUrl, prUrl],
    );
    for (const { init } of stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("accepts a list entry that reports merged as false", async () => {
    assert.equal(await readOpenWith(openGithub({ open: () => json([openPr()]) })), true);
  });

  test("refuses untrusted inputs before any read", async () => {
    assert.equal(await readOpenPreviewPr(), undefined);
    assert.equal(await readOpenPreviewPr(null), undefined);
    assert.equal(await readOpenPreviewPr({ desired, githubToken }), undefined);
    const cases = {
      "no desired": { desired: undefined },
      "extra field": { desired: { ...desired, extra: true } },
      "other environment": { desired: { ...desired, environment_id: "wp-000000-41" } },
      "no token": { githubToken: undefined },
      "bad token": { githubToken: "bad token" },
      "numeric token": { githubToken: 7 },
    };
    for (const [name, input] of Object.entries(cases)) {
      const stub = openGithub();
      assert.equal(await readOpenWith(stub, input), undefined, name);
      assert.equal(stub.calls.length, 0, name);
    }
  });

  test("refuses a PR read that does not prove the open desired PR", async () => {
    const cases = {
      closed: unmerged(),
      merged: prFor(),
      "closed_at set": openPr({ closed_at: "2026-12-01T10:00:00Z" }),
      "merged_at set": openPr({ merged_at: "2026-12-01T10:00:00Z" }),
      "merged true": openPr({ merged: true }),
      "missing merged": openPr({ merged: undefined }),
      "null merged": openPr({ merged: null }),
      "missing closed_at": openPr({ closed_at: undefined }),
      "missing merged_at": openPr({ merged_at: undefined }),
      "draft-like state": openPr({ state: "draft" }),
      "other number": openPr({ number: 42 }),
      "string number": openPr({ number: "41" }),
      "fractional number": openPr({ number: 41.5 }),
      "other base": openPr({ base: { ref: "release", repo: repo() } }),
      "missing base": openPr({ base: undefined }),
      "fork base": openPr({ base: { ref: "main", repo: repo({ id: 1 }) } }),
      "fork head": openPr({ head: { ref: headRef, sha: headSha, repo: repo({ id: 1 }) } }),
      "head owner": openPr({ head: { ref: headRef, sha: headSha, repo: repo({ owner: { id: 1 } }) } }),
      "deleted fork head": openPr({ head: { ref: headRef, sha: headSha, repo: null } }),
      "other head ref": openPr({ head: { ref: "feature/other", sha: headSha, repo: repo() } }),
      "other head sha": openPr({ head: { ref: headRef, sha: "b".repeat(40), repo: repo() } }),
      "missing head": openPr({ head: undefined }),
      array: [openPr()],
      null: null,
    };
    for (const [name, pr] of Object.entries(cases)) {
      const stub = openGithub({ prs: [pr] });
      assert.equal(await readOpenWith(stub), undefined, name);
      assert.deepEqual(stub.calls.map(({ url }) => url), [prUrl], name);
    }
  });

  test("refuses failed, redirected, oversized or malformed PR responses", async () => {
    const redirected = json(openPr());
    Object.defineProperty(redirected, "redirected", { value: true });
    const cases = {
      404: () => new Response("{}", { status: 404 }),
      500: () => new Response("{}", { status: 500 }),
      301: () => new Response(null, { status: 301, headers: { location: "https://example.test/" } }),
      redirected: () => redirected,
      "not json": () => json("{not json"),
      "invalid utf-8": () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      oversized: () => json(openPr(), { headers: { "content-length": String(2 * 1024 * 1024) } }),
      "oversized stream": () => json(JSON.stringify({ ...openPr(), pad: "x".repeat(1024 * 1024) })),
      "not a response": () => ({ status: 200, ok: true, json: async () => openPr() }),
      throws: () => {
        throw new Error(`leak ${githubToken}`);
      },
    };
    for (const [name, respond] of Object.entries(cases)) {
      const stub = openGithub({ prs: [respond] });
      assert.equal(await readOpenWith(stub), undefined, name);
    }
  });

  test("refuses an open list that is not exactly this PR", async () => {
    const cases = {
      empty: () => json([]),
      "another PR only": () => json([listed({ number: 99 })]),
      "this and another": () => json([listed(), listed({ number: 99 })]),
      "another and this": () => json([listed({ number: 99 }), listed()]),
      "paginated with this": () => json([listed()], { headers: { link: `<${api}/pulls?page=2>; rel="next"` } }),
      "ambiguous link": () => json([listed()], { headers: { link: "invalid" } }),
      "other head sha": () => json([listed({ head: { ref: headRef, sha: "b".repeat(40), repo: repo() } })]),
      "other head ref": () => json([listed({ head: { ref: "feature/other", sha: headSha, repo: repo() } })]),
      "fork head": () => json([listed({ head: { ref: headRef, sha: headSha, repo: repo({ id: 1 }) } })]),
      "other base": () => json([listed({ base: { ref: "release", repo: repo() } })]),
      "fork base": () => json([listed({ base: { ref: "main", repo: repo({ owner: { id: 1 } }) } })]),
      "closed entry": () => json([listed({ state: "closed", closed_at: "2026-12-01T10:00:00Z" })]),
      "closed_at set": () => json([listed({ closed_at: "2026-12-01T10:00:00Z" })]),
      "merged_at set": () => json([listed({ merged_at: "2026-12-01T10:00:00Z" })]),
      "merged true": () => json([{ ...listed(), merged: true }]),
      "missing closed_at": () => json([listed({ closed_at: undefined })]),
      "string number": () => json([listed({ number: "41" })]),
      "empty entry": () => json([{}]),
      "null entry": () => json([null]),
      object: () => json({ items: [listed()] }),
      null: () => json(null),
      failed: () => new Response("[]", { status: 502 }),
      "not json": () => json("[,"),
    };
    for (const [name, open] of Object.entries(cases)) {
      const stub = openGithub({ open });
      assert.equal(await readOpenWith(stub), undefined, name);
      assert.deepEqual(stub.calls.map(({ url }) => url), [prUrl, openUrl], name);
    }
  });

  test("refuses a PR closed, merged, moved or retargeted during the check", async () => {
    const cases = {
      closed: unmerged(),
      merged: prFor(),
      "new head": openPr({ head: { ref: headRef, sha: "c".repeat(40), repo: repo() } }),
      retargeted: openPr({ base: { ref: "release", repo: repo() } }),
      "merged flag": openPr({ merged: true }),
      vanished: () => new Response("{}", { status: 404 }),
      malformed: () => json("{"),
    };
    for (const [name, second] of Object.entries(cases)) {
      const stub = openGithub({ prs: [openPr(), second] });
      assert.equal(await readOpenWith(stub), undefined, name);
      assert.equal(stub.calls.length, 3, name);
    }
  });

  test("refuses when a concurrent open PR on the branch appears between the PR reads", async () => {
    let raced = false;
    const stub = openGithub({
      prs: [
        () => {
          raced = true;
          return json(openPr());
        },
      ],
      open: () => json(raced ? [listed({ number: 77 }), listed()] : [listed()]),
    });
    assert.equal(await readOpenWith(stub), undefined);
  });

  test("keeps concurrent reads independent", async () => {
    const otherSha = "d".repeat(40);
    const other = desiredFor({ head_sha: otherSha });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const atOther = { head: { ref: headRef, sha: otherSha, repo: repo() } };
    const request = async (url) => {
      await gate;
      if (url === openUrl) return json([listed(atOther)]);
      return json(openPr(atOther));
    };
    const results = Promise.all([
      readOpenPreviewPr({ desired, githubToken, request }),
      readOpenPreviewPr({ desired: other, githubToken, request }),
    ]);
    release();
    assert.deepEqual(await results, [undefined, true]);
  });

  test("never throws or leaks a provider value", async () => {
    const secret = "provider-secret-value";
    const stub = openGithub({
      open: () => {
        throw new Error(secret);
      },
    });
    const result = await readOpenWith(stub);
    assert.equal(result, undefined);
    assert.ok(!JSON.stringify(result ?? null).includes(secret));
  });
});
