import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { discoverPreviewBranch } from "./discover-neon.mjs";
import { repositoryId } from "./target.mjs";

// A synthetic Neon. Every value is a stub; nothing here reaches a provider.
const projectId = "integration-project";
const accessToken = "stub-neon-key";
const api = "https://console.neon.tech/api/v2/";
const headRef = "feature/neon";
const desired = desiredPreviewEnvironment({
  repository_id: repositoryId,
  pr_number: 41,
  head_sha: "a".repeat(40),
  head_ref: headRef,
});

const branch = (id, name, change = {}) => ({
  id,
  project_id: projectId,
  parent_id: "br-main-0",
  name,
  current_state: "ready",
  default: false,
  primary: false,
  protected: false,
  ...change,
});
const writer = (branchId, change = {}) => ({
  id: `ep-${branchId.slice(3)}`,
  branch_id: branchId,
  project_id: projectId,
  type: "read_write",
  host: `ep-${branchId.slice(3)}.eu-central-1.aws.neon.tech`,
  ...change,
});

const json = (value, init = {}) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

/**
 * A fake Neon: `pages` is the cursor-paged list in order; `records` maps a
 * branch ID to the record GET returns; `endpoints` maps it to its endpoints.
 */
const neon = ({ pages, records = {}, endpoints = {}, respond } = {}) => {
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url: url.href, init });
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    const override = respond?.(url);
    if (override) return override;
    const list = `/api/v2/projects/${projectId}/branches`;
    if (url.pathname === list) {
      assert.equal(url.searchParams.get("search"), `preview/${headRef}`);
      assert.equal(url.searchParams.get("limit"), "100");
      const cursor = url.searchParams.get("cursor");
      const index = cursor === null ? 0 : Number(cursor.slice("page-".length));
      const page = pages[index];
      const pagination = index + 1 < pages.length ? { next: `page-${index + 1}` } : {};
      return json({ branches: page, annotations: {}, pagination });
    }
    const [, id, rest] = url.pathname.match(/^\/api\/v2\/projects\/[^/]+\/branches\/([^/]+)(\/endpoints)?$/) ?? [];
    if (id && !rest && records[id]) return json({ branch: records[id] });
    if (id && rest && endpoints[id]) return json({ endpoints: endpoints[id] });
    return json({ message: "not found" }, { status: 404 });
  };
  return { request, calls };
};

const discover = (fake, change = {}) =>
  discoverPreviewBranch({ desired, projectId, accessToken, request: fake.request, ...change });

const exact = branch("br-exact-1", `preview/${headRef}`);
const verified = (list, change = {}) =>
  neon({
    pages: list,
    records: { [exact.id]: exact },
    endpoints: { [exact.id]: [writer(exact.id), writer(exact.id, { id: "ep-reader", type: "read_only" })] },
    ...change,
  });

describe("discoverPreviewBranch", () => {
  test("returns the exact branch among concurrent PRs' branches, reading metadata only", async () => {
    const fake = verified([
      [
        branch("br-other-1", `preview/${headRef}-2`),
        exact,
        branch("br-other-2", `preview/${headRef}/nested`),
        branch("br-other-3", `old/preview/${headRef}`),
      ],
    ]);
    assert.equal(await discover(fake), exact.id);
    assert.deepEqual(
      fake.calls.map(({ url }) => new URL(url).pathname),
      [
        `/api/v2/projects/${projectId}/branches`,
        `/api/v2/projects/${projectId}/branches/${exact.id}`,
        `/api/v2/projects/${projectId}/branches/${exact.id}/endpoints`,
      ],
    );
    assert.ok(fake.calls.every(({ url }) => url.startsWith(api) && !url.includes("connection_uri")));
  });

  test("follows every cursor page and finds a branch on a later page", async () => {
    const fake = verified([
      [branch("br-other-1", `preview/${headRef}-a`)],
      [branch("br-other-2", `preview/${headRef}-b`)],
      [exact],
    ]);
    assert.equal(await discover(fake), exact.id);
    assert.deepEqual(
      fake.calls.slice(0, 3).map(({ url }) => new URL(url).searchParams.get("cursor")),
      [null, "page-1", "page-2"],
    );
  });

  test("rejects a duplicate exact name, even on another page", async () => {
    const twin = branch("br-twin-1", exact.name);
    assert.equal(await discover(verified([[exact, twin]])), undefined);
    assert.equal(await discover(verified([[exact], [twin]])), undefined);
  });

  test("returns undefined when no exact branch exists", async () => {
    assert.equal(await discover(verified([[]])), undefined);
    assert.equal(await discover(verified([[branch("br-other-1", `preview/${headRef}-2`)]])), undefined);
  });

  test("ignores a stale branch left by the PR's previous head ref", async () => {
    const stale = branch("br-stale-1", "preview/feature/neon-old");
    const renamed = desiredPreviewEnvironment({
      repository_id: repositoryId,
      pr_number: 41,
      head_sha: "a".repeat(40),
      head_ref: "feature/neon-new",
    });
    const fake = neon({
      pages: [[stale]],
      records: { [stale.id]: stale },
      endpoints: { [stale.id]: [writer(stale.id)] },
      respond: (url) =>
        url.pathname.endsWith("/branches") && url.searchParams.get("search") === "preview/feature/neon-new"
          ? json({ branches: [stale], pagination: {} })
          : undefined,
    });
    assert.equal(await discover(fake, { desired: renamed }), undefined);
  });

  test("rejects a branch that changed between the list and the exact read", async () => {
    const moved = { ...exact, name: "preview/someone-else" };
    assert.equal(await discover(verified([[exact]], { records: { [exact.id]: moved } })), undefined);
  });

  test("rejects ineligible branches", async () => {
    for (const change of [
      { default: true },
      { primary: true },
      { current_state: "init" },
      { current_state: "resetting" },
    ]) {
      const candidate = { ...exact, ...change };
      const fake = verified([[candidate]], { records: { [exact.id]: candidate } });
      assert.equal(await discover(fake), undefined, JSON.stringify(change));
    }
  });

  test("requires a unique read-write endpoint", async () => {
    for (const list of [[], [writer(exact.id), writer(exact.id, { id: "ep-second" })], [writer(exact.id, { branch_id: "br-other-1" })]]) {
      assert.equal(await discover(verified([[exact]], { endpoints: { [exact.id]: list } })), undefined);
    }
  });

  test("rejects malformed list evidence anywhere in the listing", async () => {
    const malformed = [
      { project_id: "other-project" },
      { id: "not-a-branch" },
      { default: "false" },
      { primary: "no" },
      { current_state: undefined },
      { name: 7 },
    ];
    for (const change of malformed) {
      const bad = branch("br-other-1", `preview/${headRef}-2`, change);
      assert.equal(await discover(verified([[exact, bad]])), undefined, JSON.stringify(change));
      assert.equal(await discover(verified([[exact], [bad]])), undefined, JSON.stringify(change));
    }
    const other = branch("br-other-1", `preview/${headRef}-2`);
    assert.equal(await discover(verified([[exact, other], [other]])), undefined, "repeated ID");
    const bodies = [
      "not json",
      JSON.stringify({ branches: "none" }),
      JSON.stringify([exact]),
      JSON.stringify({ branches: [exact], pagination: "next" }),
      JSON.stringify({ branches: [exact], pagination: { next: 5 } }),
      JSON.stringify({ branches: [exact], pagination: { next: "bad cursor\n" } }),
      JSON.stringify({ branches: [], pagination: { next: "page-1" } }),
      JSON.stringify({ branches: Array.from({ length: 101 }, (_, i) => branch(`br-n-${i}`, `n${i}`)) }),
    ];
    for (const body of bodies) {
      const fake = verified([[exact]], {
        respond: (url) => (url.pathname.endsWith("/branches") ? json(body) : undefined),
      });
      assert.equal(await discover(fake), undefined, body.slice(0, 60));
    }
  });

  test("rejects a cursor loop and an unbounded listing", async () => {
    const loop = verified([[exact]], {
      respond: (url) =>
        url.pathname.endsWith("/branches")
          ? json({
              branches: [branch(`br-loop-${url.searchParams.get("cursor") ?? "0"}`, "x")],
              pagination: { next: "same" },
            })
          : undefined,
    });
    assert.equal(await discover(loop), undefined);
    let n = 0;
    const endless = verified([[exact]], {
      respond: (url) => {
        if (!url.pathname.endsWith("/branches")) return undefined;
        n += 1;
        return json({ branches: [branch(`br-page-${n}`, "x")], pagination: { next: `c${n}` } });
      },
    });
    assert.equal(await discover(endless), undefined);
    assert.equal(n, 20);
  });

  test("refuses failed, redirected and oversized responses", async () => {
    const statuses = [
      json({}, { status: 302, headers: { location: "https://example.invalid/" } }),
      json({}, { status: 401 }),
      json({}, { status: 500 }),
      json({ branches: [exact], filler: "x".repeat(1024 * 1024) }),
      json({ branches: [exact] }, { headers: { "content-length": String(2 * 1024 * 1024) } }),
    ];
    for (const response of statuses) {
      const fake = verified([[exact]], {
        respond: (url) => (url.pathname.endsWith("/branches") ? response : undefined),
      });
      assert.equal(await discover(fake), undefined, String(response.status));
    }
    const redirected = Object.defineProperty(json({ branch: exact }), "redirected", { value: true });
    const fake = verified([[exact]], {
      respond: (url) => (url.pathname.endsWith(`/branches/${exact.id}`) ? redirected : undefined),
    });
    assert.equal(await discover(fake), undefined);
    assert.equal(await discover(verified([[exact]], { respond: () => { throw new Error("network"); } })), undefined);
  });

  test("rejects untrusted inputs before any request", async () => {
    const fake = verified([[exact]]);
    const altered = structuredClone(desired);
    altered.branch.neon_branch_name = "preview/someone-else";
    for (const change of [
      { desired: altered },
      { desired: undefined },
      { projectId: "Bad/Project" },
      { projectId: undefined },
      { accessToken: "" },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await discover(fake, change), undefined, Object.keys(change)[0]);
    }
    assert.equal(fake.calls.length, 0);
    assert.equal(await discoverPreviewBranch(), undefined);
  });
});
