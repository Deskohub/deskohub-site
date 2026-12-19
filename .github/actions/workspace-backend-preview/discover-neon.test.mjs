import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import {
  discoverPreviewBranch,
  discoverPreviewBranchBinding,
  observeApprovedPreviewBranch,
  verifyUnusedPreviewBranch,
  verifiedDatabaseEndpoint,
  withPreviewDatabaseConnection,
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

describe("withPreviewDatabaseConnection", () => {
  // Synthetic connection values only; the password is a stub.
  const pooledHost = (id) => `ep-${id.slice(3)}-pooler.eu-central-1.aws.neon.tech`;
  const fingerprint = (id) =>
    previewDatabaseEndpoint(`postgresql://stub-user:stub-pass@ep-${id.slice(3)}.eu-central-1.aws.neon.tech/neondb?sslmode=require`);
  const password = "npg_stubPassword0";
  const pooledUri = (id, rest = "?sslmode=require&channel_binding=require") =>
    `postgresql://neondb_owner:${password}@${pooledHost(id)}/neondb${rest}`;
  const connectionPath = `/api/v2/projects/${projectId}/connection_uri`;

  /**
   * A verified fake Neon that also answers `connection_uri` with `body` (or
   * `reply(url)`), then applies `drift` to its records and endpoints.
   */
  const connected = ({ list = [[exact]], body, reply, drift, records, endpoints } = {}) => {
    const state = {
      records: records ?? { [exact.id]: exact },
      endpoints: endpoints ?? { [exact.id]: [writer(exact.id), writer(exact.id, { id: "ep-reader", type: "read_only" })] },
    };
    const fake = verified(list, {
      records: state.records,
      endpoints: state.endpoints,
      respond: (url) => {
        if (url.pathname !== connectionPath) return undefined;
        const response = reply ? reply(url) : json(body ?? { uri: pooledUri(exact.id) });
        drift?.(state);
        return response;
      },
    });
    return fake;
  };
  const consumer = (result = true) => {
    const seen = [];
    const consume = async (...args) => {
      seen.push({ args, text: new TextDecoder().decode(args[0]), copy: Uint8Array.from(args[0]) });
      return typeof result === "function" ? result(...args) : result;
    };
    return { consume, seen };
  };
  const lend = (fake, consume, change = {}) =>
    withPreviewDatabaseConnection(
      {
        desired,
        projectId,
        branchId: exact.id,
        databaseEndpoint: fingerprint(exact.id),
        accessToken,
        request: fake.request,
        ...change,
      },
      consume,
    );
  const paths = (fake) => fake.calls.map(({ url }) => new URL(url).pathname);
  const discovery = [
    `/api/v2/projects/${projectId}/branches`,
    `/api/v2/projects/${projectId}/branches/${exact.id}`,
    `/api/v2/projects/${projectId}/branches/${exact.id}/endpoints`,
  ];

  test("lends the confirmed writer's pooled URI once, between two matching discoveries, then wipes it", async () => {
    const fake = connected();
    const { consume, seen } = consumer();
    assert.equal(await lend(fake, consume), true);
    assert.deepEqual(paths(fake), [...discovery, connectionPath, ...discovery]);
    const connection = new URL(fake.calls[3].url);
    assert.equal(
      connection.search,
      `?branch_id=${exact.id}&endpoint_id=ep-exact-1&database_name=neondb&role_name=neondb_owner&pooled=true`,
    );
    assert.equal(fake.calls[3].init.method, "GET");
    assert.equal(fake.calls[3].init.body, undefined);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].args.length, 1);
    assert.ok(seen[0].args[0] instanceof Uint8Array);
    assert.equal(seen[0].text, pooledUri(exact.id));
    assert.deepEqual(seen[0].copy, new TextEncoder().encode(pooledUri(exact.id)));
    assert.ok(seen[0].args[0].every((byte) => byte === 0), "wiped after the callback settles");
  });

  test("wipes the bytes only after the callback settles", async () => {
    let lent;
    let release;
    const settled = new Promise((resolve) => { release = resolve; });
    const pending = lend(connected(), (bytes) => {
      lent = bytes;
      return settled;
    });
    while (!lent) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(new TextDecoder().decode(lent), pooledUri(exact.id));
    release(true);
    assert.equal(await pending, true);
    assert.ok(lent.every((byte) => byte === 0));
  });

  test("accepts Neon's JSON escapes of a canonical URI", async () => {
    const escaped = `{ "uri" : "${pooledUri(exact.id).replaceAll("&", "\\u0026").replaceAll("/", "\\/")}" }\n`;
    const { consume, seen } = consumer();
    assert.equal(await lend(connected({ body: escaped }), consume), true);
    assert.equal(seen[0].text, pooledUri(exact.id));
  });

  test("accepts each canonical pooled URI shape", async () => {
    for (const rest of [
      "?sslmode=require",
      "?sslmode=require&channel_binding=require",
      "?channel_binding=require&sslmode=require",
    ]) {
      for (const port of ["", ":5432"]) {
        const uri = pooledUri(exact.id, rest).replace(".neon.tech/", `.neon.tech${port}/`);
        const { consume, seen } = consumer();
        assert.equal(await lend(connected({ body: { uri } }), consume), true, uri);
        assert.equal(seen[0].text, uri);
      }
    }
  });

  test("resolves true only for a callback's literal true, wiping in every case", async () => {
    for (const result of [false, "true", 1, undefined, null, {}, Promise.resolve(false)]) {
      const { consume, seen } = consumer(() => result);
      assert.equal(await lend(connected(), consume), false, String(result));
      assert.equal(seen.length, 1);
      assert.ok(seen[0].args[0].every((byte) => byte === 0));
    }
    let lent;
    for (const consume of [
      (bytes) => { lent = bytes; throw new Error(`leak ${pooledUri(exact.id)}`); },
      async (bytes) => { lent = bytes; throw new Error("rejected"); },
    ]) {
      lent = undefined;
      assert.equal(await lend(connected(), consume), false);
      assert.ok(lent.length > 0 && lent.every((byte) => byte === 0));
    }
    let syncBytes;
    assert.equal(await lend(connected(), (bytes) => { syncBytes = bytes; return true; }), true);
    assert.ok(syncBytes.every((byte) => byte === 0));
  });

  test("keeps PRs at the same SHA isolated to their own branch and writer", async () => {
    const otherRef = "feature/neon-other";
    const otherDesired = desiredPreviewEnvironment({
      repository_id: repositoryId,
      pr_number: 42,
      head_sha: "a".repeat(40),
      head_ref: otherRef,
    });
    const other = branch("br-other-9", `preview/${otherRef}`);
    const shared = () =>
      neon({
        pages: [[exact, other]],
        records: { [exact.id]: exact, [other.id]: other },
        endpoints: { [exact.id]: [writer(exact.id)], [other.id]: [writer(other.id)] },
        search: null,
        respond: (url) => {
          if (url.pathname === `/api/v2/projects/${projectId}/branches`) {
            const search = url.searchParams.get("search");
            return json({ branches: [exact, other].filter(({ name }) => name === search), pagination: {} });
          }
          if (url.pathname !== connectionPath) return undefined;
          return json({ uri: pooledUri(url.searchParams.get("branch_id")) });
        },
      });

    for (const change of [
      { branchId: other.id },
      { databaseEndpoint: fingerprint(other.id) },
      { branchId: other.id, databaseEndpoint: fingerprint(other.id) },
    ]) {
      const fake = shared();
      const { consume, seen } = consumer();
      assert.equal(await lend(fake, consume, change), false, JSON.stringify(change));
      assert.equal(seen.length, 0);
      assert.ok(!paths(fake).includes(connectionPath));
    }

    const fake = shared();
    const { consume, seen } = consumer();
    assert.equal(
      await lend(fake, consume, { desired: otherDesired, branchId: other.id, databaseEndpoint: fingerprint(other.id) }),
      true,
    );
    assert.equal(seen[0].text, pooledUri(other.id));
    assert.ok(!fake.calls.some(({ url }) => url.includes(exact.id)));
  });

  test("refuses a replacement branch even if it now has the original writer", async () => {
    const replacement = branch("br-replacement-2", exact.name);
    const list = [[exact]];
    const fake = connected({
      list,
      drift: ({ records, endpoints }) => {
        list[0] = [replacement];
        records[replacement.id] = replacement;
        endpoints[replacement.id] = [writer(exact.id, { branch_id: replacement.id })];
      },
    });
    const { consume, seen } = consumer();
    assert.equal(await lend(fake, consume), false);
    assert.equal(seen.length, 0);
    assert.ok(paths(fake).at(-1).endsWith("/" + replacement.id + "/endpoints"));
  });

  test("refuses when the writer or branch drifts across the connection read", async () => {
    const drifts = [
      (state) => { state.endpoints[exact.id] = [writer(exact.id, { id: "ep-moved-2", host: "ep-moved-2.eu-central-1.aws.neon.tech" })]; },
      (state) => { state.endpoints[exact.id] = [writer(exact.id, { host: "ep-exact-1.us-east-2.aws.neon.tech" })]; },
      (state) => { state.endpoints[exact.id] = [writer(exact.id), writer(exact.id, { id: "ep-second-2" })]; },
      (state) => { state.endpoints[exact.id] = []; },
      (state) => { state.records[exact.id] = { ...exact, name: "preview/someone-else" }; },
      (state) => { state.records[exact.id] = { ...exact, default: true }; },
      (state) => { delete state.records[exact.id]; },
    ];
    for (const drift of drifts) {
      const fake = connected({ drift });
      const { consume, seen } = consumer();
      assert.equal(await lend(fake, consume), false, String(drift));
      assert.equal(seen.length, 0);
      assert.equal(paths(fake).filter((path) => path === connectionPath).length, 1);
    }
  });

  test("refuses a branch or writer that no longer matches the confirmation before reading the connection", async () => {
    const cases = [
      { change: { branchId: "br-stale-1" } },
      { change: { databaseEndpoint: "0".repeat(64) } },
      { fake: connected({ endpoints: { [exact.id]: [writer(exact.id, { id: "ep-new-3", host: "ep-new-3.eu-central-1.aws.neon.tech" })] } }) },
      { fake: connected({ list: [[]] }) },
      { fake: connected({ list: [[exact, branch("br-twin-1", exact.name)]] }) },
    ];
    for (const { change = {}, fake = connected() } of cases) {
      const { consume, seen } = consumer();
      assert.equal(await lend(fake, consume, change), false, JSON.stringify(change));
      assert.equal(seen.length, 0);
      assert.ok(!paths(fake).includes(connectionPath));
    }
  });

  test("refuses every non-canonical URI or response shape", async () => {
    const host = pooledHost(exact.id);
    const uris = [
      `postgres://neondb_owner:${password}@${host}/neondb?sslmode=require`,
      `POSTGRESQL://neondb_owner:${password}@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@ep-exact-1.eu-central-1.aws.neon.tech/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@ep-other-9-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host.toUpperCase()}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}./neondb?sslmode=require`,
      `postgresql://other_role:${password}@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:npg%5Fstub@${host}/neondb?sslmode=require`,
      `postgresql://neondb%5Fowner:${password}@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@evil.example@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${"a".repeat(1100)}@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}:5433/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}:05432/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}:/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/otherdb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb/?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/%6Eeondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb`,
      `postgresql://neondb_owner:${password}@${host}/neondb?`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=prefer`,
      `postgresql://neondb_owner:${password}@${host}/neondb?channel_binding=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&channel_binding=prefer`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&channel_binding=require&channel_binding=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&options=x`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&host=evil.example`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require&`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode%3Drequire`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require#x`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require\n`,
      ` postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require`,
      `postgresql://neondb_owner:${password}@${host}/neondb?sslmode=require;`,
      `postgresql:\\\\neondb_owner:${password}@${host}/neondb?sslmode=require`,
    ];
    const bodies = [
      ...uris.map((uri) => ({ uri })),
      { uri: pooledUri(exact.id), password },
      { uri: pooledUri(exact.id), extra: null },
      { uri: 7 },
      { uri: [pooledUri(exact.id)] },
      {},
      [pooledUri(exact.id)],
      `{"uri":"postgresql://x","uri":"${pooledUri(exact.id)}"}`,
      `{"uri":"${pooledUri(exact.id)}","uri":"${pooledUri(exact.id)}"}`,
      `{"\\u0075ri":"postgresql://x","uri":"${pooledUri(exact.id)}"}`,
      "not json",
      "null",
    ];
    for (const body of bodies) {
      const fake = connected({ body });
      const { consume, seen } = consumer();
      assert.equal(await lend(fake, consume), false, JSON.stringify(body).slice(0, 120));
      assert.equal(seen.length, 0);
      assert.deepEqual(paths(fake), [...discovery, connectionPath], "no rediscovery after a refused URI");
    }
  });

  test("refuses failed, redirected, oversized or unavailable connection reads without retrying", async () => {
    const replies = [
      () => json({}, { status: 302, headers: { location: "https://example.invalid/" } }),
      () => json({ message: "unauthorized" }, { status: 401 }),
      () => json({ message: "not found" }, { status: 404 }),
      () => json({}, { status: 500 }),
      () => Object.defineProperty(json({ uri: pooledUri(exact.id) }), "redirected", { value: true }),
      () => json({ uri: pooledUri(exact.id), filler: "x".repeat(32 * 1024) }),
      () => json({ uri: pooledUri(exact.id) }, { headers: { "content-length": String(64 * 1024) } }),
      () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }),
      () => { throw new Error(`network ${accessToken}`); },
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      () => ({ status: 200, json: async () => ({ uri: pooledUri(exact.id) }) }),
    ];
    for (const reply of replies) {
      const fake = connected({ reply });
      const { consume, seen } = consumer();
      const result = await lend(fake, consume);
      assert.equal(result, false, String(reply));
      assert.equal(seen.length, 0);
      assert.equal(paths(fake).filter((path) => path === connectionPath).length, 1);
    }
    const discoveryDown = connected();
    const failing = { request: async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/endpoints")) throw new Error("down");
      return discoveryDown.request(input, init);
    } };
    assert.equal(await lend(failing, consumer().consume), false);
    assert.ok(!paths(discoveryDown).includes(connectionPath));
  });

  test("rejects untrusted inputs before any request and never throws", async () => {
    const fake = connected();
    const { consume, seen } = consumer();
    const altered = structuredClone(desired);
    altered.branch.neon_branch_name = "preview/someone-else";
    for (const change of [
      { desired: altered },
      { desired: undefined },
      { projectId: "Bad/Project" },
      { accessToken: "bad token" },
      { request: undefined },
      { branchId: undefined },
      { branchId: "not-a-branch" },
      { databaseEndpoint: undefined },
      { databaseEndpoint: "A".repeat(64) },
      { databaseEndpoint: fingerprint(exact.id).slice(1) },
    ]) {
      assert.equal(await lend(fake, consume, change), false, Object.keys(change)[0]);
    }
    for (const bad of [undefined, null, "consume", { consume }]) {
      assert.equal(await lend(fake, bad), false);
    }
    assert.equal(await withPreviewDatabaseConnection(), false);
    assert.equal(await withPreviewDatabaseConnection(null, consume), false);
    const throwing = { get desired() { throw new Error(`boom ${accessToken}`); } };
    assert.equal(await withPreviewDatabaseConnection(throwing, consume), false);
    assert.equal(fake.calls.length, 0);
    assert.equal(seen.length, 0);
  });

  test("reads each input once, so a changing getter cannot swap the branch mid-flight", async () => {
    const fake = connected();
    const { consume } = consumer();
    let reads = 0;
    const input = {
      desired,
      projectId,
      databaseEndpoint: fingerprint(exact.id),
      accessToken,
      request: fake.request,
      get branchId() {
        reads += 1;
        return reads === 1 ? exact.id : "br-other-9";
      },
    };
    assert.equal(await withPreviewDatabaseConnection(input, consume), true);
    assert.equal(reads, 1);
  });

  test("discovery and binding never reach connection_uri", async () => {
    const fake = connected();
    await discover(fake);
    await discoverPreviewBranchBinding({ desired, projectId, accessToken, request: fake.request });
    assert.ok(!paths(fake).includes(connectionPath));
  });
});

describe("an unused integration branch name before the first deployment", () => {
  const other = branch("br-other-1", exact.name + "-sibling");
  const check = (fake, overrides) => verifyUnusedPreviewBranch({
    desired, projectId, accessToken, request: fake.request, ...overrides,
  });

  test("requires an exhaustive project listing and leaves every branch alone", async () => {
    const fake = neon({ pages: [[other], [branch("br-main", "main", { default: true })]], search: null });
    assert.equal(await check(fake), true);
    assert.equal(fake.calls.length, 2);
    assert.equal(await check(neon({ pages: [[other], [exact]], search: null })), false);
    assert.equal(await check(neon({ pages: [[{ ...exact, current_state: "deleting" }]], search: null })), false);
  });

  test("a failed, inconsistent or ambiguous list never establishes absence", async () => {
    for (const body of [
      {}, { branches: [], error: "busy" }, { branches: [], pagination: { next: "cursor" } },
      { branches: [{ ...other, project_id: "another" }] }, { branches: [other, other] },
    ]) {
      assert.equal(await check(neon({ respond: () => json(body) })), false);
    }
    const empty = neon({ pages: [[]], search: null });
    assert.equal(await check(empty, { projectId: "another/project" }), false);
    assert.equal(await check(empty, { desired: { ...desired, branch: { head_ref: "main" } } }), false);
    assert.equal(await check(empty, { request: undefined }), false);
    assert.equal(empty.calls.length, 0);
  });
});
