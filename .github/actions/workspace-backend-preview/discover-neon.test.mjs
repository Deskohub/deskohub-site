import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import {
  discoverPreviewBranch,
  discoverPreviewBranchBinding,
  observeApprovedPreviewBranch,
  verifiedDatabaseEndpoint,
} from "./discover-neon.mjs";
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
 * `search` is the list filter the caller must send, or `null` for none.
 */
const neon = ({ pages, records = {}, endpoints = {}, respond, search = `preview/${headRef}` } = {}) => {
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
      assert.equal(url.searchParams.get("search"), search);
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
    return json({ request_id: "req-1", code: "", message: "branch not found" }, { status: 404 });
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

  test("returns an archived exact branch", async () => {
    const archived = { ...exact, current_state: "archived" };
    const fake = verified([[archived]], { records: { [exact.id]: archived } });
    assert.equal(await discover(fake), exact.id);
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

describe("verifiedDatabaseEndpoint", () => {
  // Synthetic endpoint values only.
  const endpointId = "ep-quiet-cell-1";
  const region = "eu-central-1.aws.neon.tech";
  const pooledHost = `${endpointId}-pooler.${region}`;
  const good = { branchId: "br-exact-1", endpointId, pooledHost };

  test("matches the fingerprint of the direct and pooled URLs on the endpoint", () => {
    const fingerprint = verifiedDatabaseEndpoint(good);
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(fingerprint, previewDatabaseEndpoint(`postgresql://stub-user:stub-pass@${endpointId}.${region}/neondb?sslmode=require`));
    assert.equal(fingerprint, previewDatabaseEndpoint(`postgres://stub-user:stub-pass@${pooledHost}:5432/neondb?sslmode=require`));
    assert.notEqual(fingerprint, previewDatabaseEndpoint(`postgresql://${endpointId}.${region}/otherdb`));
    assert.notEqual(fingerprint, verifiedDatabaseEndpoint({ ...good, endpointId: "ep-other-2", pooledHost: `ep-other-2-pooler.${region}` }));
    assert.ok(!fingerprint.includes(endpointId) && !fingerprint.includes(region));
  });

  test("returns undefined for malformed metadata", () => {
    const long = `ep-${"a".repeat(60)}`;
    for (const change of [
      { endpointId: undefined },
      { endpointId: "EP-quiet-cell-1", pooledHost: `EP-quiet-cell-1-pooler.${region}` },
      { endpointId: "ep-quiet-cell-1-pooler", pooledHost: `ep-quiet-cell-1-pooler-pooler.${region}` },
      { endpointId: "ep-quiet--cell", pooledHost: `ep-quiet--cell-pooler.${region}` },
      { endpointId: "ep-quiet-cell-", pooledHost: `ep-quiet-cell--pooler.${region}` },
      { endpointId: "quiet-cell-1", pooledHost: `quiet-cell-1-pooler.${region}` },
      { endpointId: long, pooledHost: `${long}-pooler.${region}` },
      { pooledHost: undefined },
      { pooledHost: `${endpointId}.${region}` },
      { pooledHost: `ep-other-2-pooler.${region}` },
      { pooledHost: `${endpointId}-pooler.neon.tech` },
      { pooledHost: `${endpointId}-pooler.${region}.evil.example` },
      { pooledHost: `${endpointId}-pooler.eu-central-1.aws.neon.tech.` },
      { pooledHost: `${endpointId}-pooler.EU-central-1.aws.neon.tech` },
      { pooledHost: `${endpointId}-pooler.-eu.aws.neon.tech` },
      { pooledHost: `${endpointId}-pooler.eu..aws.neon.tech` },
      { pooledHost: `${endpointId}-pooler.${"a".repeat(64)}.neon.tech` },
      { pooledHost: `${endpointId}-pooler.${region}:5432` },
      { pooledHost: `user:pw@${pooledHost}` },
      { pooledHost: `${pooledHost}/neondb` },
      { pooledHost: `${endpointId}-pooler.${"a.".repeat(130)}neon.tech` },
      { branchId: undefined },
      { branchId: "not-a-branch" },
    ]) {
      assert.equal(verifiedDatabaseEndpoint({ ...good, ...change }), undefined, JSON.stringify(change));
    }
    for (const value of [undefined, null, "ep-quiet-cell-1", [good]]) {
      assert.equal(verifiedDatabaseEndpoint(value), undefined);
    }
    const throwing = { ...good, get pooledHost() { throw new Error("boom"); } };
    assert.equal(verifiedDatabaseEndpoint(throwing), undefined);
  });
});

describe("discoverPreviewBranchBinding", () => {
  const bind = (fake, change = {}) =>
    discoverPreviewBranchBinding({ desired, projectId, accessToken, request: fake.request, ...change });
  const fingerprint = (id) =>
    previewDatabaseEndpoint(`postgresql://stub-user:stub-pass@ep-${id.slice(3)}.eu-central-1.aws.neon.tech/neondb?sslmode=require`);

  test("returns the branch ID and endpoint fingerprint from the same reads, leaking no host or endpoint ID", async () => {
    const fake = verified([[branch("br-other-1", `preview/${headRef}-2`), exact]]);
    const binding = await bind(fake);
    assert.deepEqual(binding, { branchId: exact.id, databaseEndpoint: fingerprint(exact.id) });
    assert.deepEqual(Object.keys(binding), ["branchId", "databaseEndpoint"]);
    const serialized = JSON.stringify(binding);
    assert.ok(!serialized.includes("ep-") && !serialized.includes("neon.tech"));
    assert.deepEqual(
      fake.calls.map(({ url }) => new URL(url).pathname),
      [
        `/api/v2/projects/${projectId}/branches`,
        `/api/v2/projects/${projectId}/branches/${exact.id}`,
        `/api/v2/projects/${projectId}/branches/${exact.id}/endpoints`,
      ],
    );
    assert.ok(fake.calls.every(({ url }) => !url.includes("connection_uri")));
  });

  test("agrees with discoverPreviewBranch on the branch ID", async () => {
    assert.equal((await bind(verified([[exact]])))?.branchId, await discover(verified([[exact]])));
  });

  test("returns undefined whenever discovery does", async () => {
    assert.equal(await bind(verified([[]])), undefined);
    assert.equal(await bind(verified([[exact, branch("br-twin-1", exact.name)]])), undefined);
    assert.equal(await bind(verified([[exact]], { endpoints: { [exact.id]: [] } })), undefined);
    const fake = verified([[exact]]);
    assert.equal(await bind(fake, { accessToken: "bad token" }), undefined);
    assert.equal(fake.calls.length, 0);
    assert.equal(await discoverPreviewBranchBinding(), undefined);
  });

  test("returns undefined for an endpoint host outside the strict pooled form", async () => {
    for (const change of [
      { host: "ep-exact-1.eu-.aws.neon.tech" },
      { id: "ep-exact-1-pooler", host: "ep-exact-1-pooler.eu-central-1.aws.neon.tech" },
      { host: "ep-exact-1.eu..aws.neon.tech" },
    ]) {
      const fake = verified([[exact]], { endpoints: { [exact.id]: [writer(exact.id, change)] } });
      assert.equal(await bind(fake), undefined, JSON.stringify(change));
    }
  });
});

describe("observeApprovedPreviewBranch", () => {
  const name = `preview/${headRef}`;
  const concurrent = [
    branch("br-main-0", "main", { default: true, primary: true }),
    branch("br-other-1", `${name}-2`),
    branch("br-other-2", `${name}/nested`),
    branch("br-other-3", `old/${name}`),
  ];
  const observe = (fake, change = {}) =>
    observeApprovedPreviewBranch({
      desired,
      projectId,
      branchId: exact.id,
      accessToken,
      request: fake.request,
      ...change,
    });
  // A fake Neon listed in full, without a search filter.
  const project = (pages, records = {}, change = {}) =>
    neon({ pages, records, search: null, ...change });

  test("reports present when the listing and the exact GET both show the approved branch", async () => {
    const fake = project([[...concurrent, exact]], { [exact.id]: exact });
    assert.equal(await observe(fake), "present");
    assert.deepEqual(
      fake.calls.map(({ url }) => new URL(url).pathname),
      [`/api/v2/projects/${projectId}/branches`, `/api/v2/projects/${projectId}/branches/${exact.id}`],
    );
    assert.ok(fake.calls.every(({ url }) => url.startsWith(api) && !url.includes("endpoints") && !url.includes("connection_uri")));
    const archived = { ...exact, current_state: "archived" };
    assert.equal(await observe(project([[archived]], { [exact.id]: archived })), "present");
  });

  test("follows every cursor page of the whole project", async () => {
    const fake = project([[concurrent[0]], [concurrent[1]], [exact, concurrent[2]]], { [exact.id]: exact });
    assert.equal(await observe(fake), "present");
    assert.deepEqual(
      fake.calls.slice(0, 3).map(({ url }) => new URL(url).searchParams.get("cursor")),
      [null, "page-1", "page-2"],
    );
    assert.equal(await observe(project([[concurrent[0]], [concurrent[1]], [concurrent[2]]])), "absent");
  });

  test("reports absent only when neither read finds the branch and Neon says not found", async () => {
    const fake = project([concurrent, [branch("br-other-4", "unrelated")]]);
    assert.equal(await observe(fake), "absent");
    assert.equal(await observe(project([[]])), "absent");
  });

  test("reports unknown when the two reads disagree", async () => {
    // Listed but missing from the exact GET, and the reverse.
    assert.equal(await observe(project([[...concurrent, exact]])), "unknown");
    assert.equal(await observe(project([concurrent], { [exact.id]: exact })), "unknown");
    // The GET shows a different branch than the listing.
    for (const change of [{ name: "preview/someone-else" }, { project_id: "other-project" }, { default: true }, { primary: true }]) {
      const fetched = { ...exact, ...change };
      assert.equal(await observe(project([[exact]], { [exact.id]: fetched })), "unknown", JSON.stringify(change));
    }
  });

  test("reports unknown for a renamed, reused, duplicated or protected-role branch", async () => {
    const renamed = { ...exact, name: `${name}-renamed` };
    assert.equal(await observe(project([[renamed]], { [exact.id]: renamed })), "unknown", "renamed");
    const reused = branch("br-new-1", name);
    assert.equal(await observe(project([[reused]], { [reused.id]: reused })), "unknown", "reused name, ID still 404");
    assert.equal(await observe(project([[reused, exact]], { [exact.id]: exact })), "unknown", "duplicate name");
    assert.equal(await observe(project([[exact], [reused]], { [exact.id]: exact })), "unknown", "duplicate on a later page");
    for (const change of [{ default: true }, { primary: true }]) {
      const candidate = { ...exact, ...change };
      assert.equal(await observe(project([[candidate]], { [exact.id]: candidate })), "unknown", JSON.stringify(change));
    }
  });

  test("accepts only Neon's JSON not-found answer as absence", async () => {
    const bodies = [
      "<html>Not Found</html>",
      "",
      JSON.stringify({ message: "forbidden" }),
      JSON.stringify({ message: "project not found" }),
      JSON.stringify({ message: "not found" }),
      JSON.stringify({ message: "branch not found", code: "PROJECT_NOT_FOUND" }),
      JSON.stringify({ code: 404, message: "branch not found" }),
      JSON.stringify(["not found"]),
      JSON.stringify({ message: "branch not found", code: "", branch: exact }),
    ];
    for (const body of bodies) {
      const fake = project([concurrent], {}, {
        respond: (url) =>
          url.pathname.endsWith(`/branches/${exact.id}`) ? json(body, { status: 404 }) : undefined,
      });
      assert.equal(await observe(fake), "unknown", body.slice(0, 40));
    }
  });

  test("reports unknown for failed, redirected, oversized or malformed reads", async () => {
    const onRecord = (response) => (url) => (url.pathname.endsWith(`/branches/${exact.id}`) ? response() : undefined);
    const onList = (response) => (url) => (url.pathname.endsWith("/branches") ? response() : undefined);
    const responses = [
      () => json({}, { status: 302, headers: { location: "https://example.invalid/" } }),
      () => json({ message: "unauthorized" }, { status: 401 }),
      () => json({ message: "not found" }, { status: 403 }),
      () => json({ message: "not found" }, { status: 500 }),
      () => json({ branch: exact, filler: "x".repeat(2 * 1024 * 1024) }),
      () => json("not json"),
      () => Object.defineProperty(json({ branch: exact }), "redirected", { value: true }),
      () => {
        throw new Error("network");
      },
    ];
    for (const [index, response] of responses.entries()) {
      assert.equal(await observe(project([[exact]], { [exact.id]: exact }, { respond: onRecord(response) })), "unknown", `record ${index}`);
      assert.equal(await observe(project([concurrent], {}, { respond: onList(response) })), "unknown", `list ${index}`);
    }
    for (const body of [{}, { branch: { ...exact, id: "bad" } }, { branch: { ...exact, default: "false" } }]) {
      assert.equal(await observe(project([[exact]], { [exact.id]: exact }, { respond: onRecord(() => json(body)) })), "unknown");
    }
    const malformedList = project([[exact, branch("br-other-1", "x", { project_id: "other-project" })]], { [exact.id]: exact });
    assert.equal(await observe(malformedList), "unknown");
    const repeated = project([[exact, concurrent[1]], [concurrent[1]]], { [exact.id]: exact });
    assert.equal(await observe(repeated), "unknown");
    let n = 0;
    const endless = project([[]], {}, {
      respond: (url) => {
        if (!url.pathname.endsWith("/branches")) return undefined;
        n += 1;
        return json({ branches: [branch(`br-page-${n}`, "x")], pagination: { next: `c${n}` } });
      },
    });
    assert.equal(await observe(endless), "unknown");
    assert.equal(n, 20);
  });

  test("rejects untrusted inputs before any request", async () => {
    const fake = project([[exact]], { [exact.id]: exact });
    const altered = structuredClone(desired);
    altered.branch.neon_branch_name = "preview/someone-else";
    for (const change of [
      { desired: altered },
      { desired: undefined },
      { projectId: "Bad/Project" },
      { branchId: "not-a-branch" },
      { branchId: undefined },
      { accessToken: "bad token" },
      { request: undefined },
    ]) {
      assert.equal(await observe(fake, change), "unknown", Object.keys(change)[0]);
    }
    assert.equal(fake.calls.length, 0);
    assert.equal(await observeApprovedPreviewBranch(), "unknown");
  });
});
