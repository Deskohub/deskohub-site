import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readClosedDeploymentInventory, readUpdatedDeploymentInventory } from "./closed-deployment-inventory.mjs";
import { projectId, repositoryId, teamId } from "./target.mjs";

const accessToken = "stub-vercel-token";
const sha = (char) => char.repeat(40);
const number = 45;
const ref = "feat/pr-45";
const approvedId = "dpl_approved";
const desired = desiredPreviewEnvironment({
  repository_id: repositoryId, pr_number: number, head_sha: sha("a"), head_ref: ref,
});
const approval = {
  repository_id: String(repositoryId), pr_number: String(number), head_ref: ref, head_sha: sha("a"),
  vercel_deployment_id: approvedId, neon_project_id: "stub-project", neon_branch_id: "br-stub-45",
};

/** A direct `/v13` record of one synthetic deployment of this PR's ref. */
const deployment = (id, { head = sha("a"), prId = number, noPr = false, createdAt = 1_765_000_000_000, state = "READY", ...extra } = {}) => ({
  id, projectId, ownerId: teamId, target: null, public: false, type: "LAMBDAS", source: "git",
  readyState: state, createdAt, url: `workspace-${id.slice(4).toLowerCase()}.vercel.app`,
  gitSource: { type: "github", repoId: repositoryId, ref, sha: head, ...(noPr ? {} : { prId }) },
  meta: {
    githubCommitRef: ref, githubCommitSha: head, githubRepoId: String(repositoryId),
    ...(noPr ? {} : { githubPrId: String(prId) }),
  },
  ...extra,
});

/** The `/v7` listing entry Vercel would give for a direct record. */
const listed = (record) => ({
  uid: record.id, name: "deskohub-workspace-site", url: record.url, projectId: record.projectId,
  target: record.target, state: record.readyState, readyState: record.readyState, type: record.type,
  source: record.source, created: record.createdAt, createdAt: record.createdAt, meta: { ...record.meta },
});

/** Only the listing fields the shared branch reader requires. */
const minimal = (record) => ({
  uid: record.id, projectId, target: null,
  meta: { githubCommitRef: ref, githubRepoId: String(repositoryId) },
});

const notFound = () => Response.json({ error: { code: "not_found", message: "Deployment not found" } }, { status: 404 });

/**
 * A synthetic Vercel API. `records` holds direct reads; the listing shows the
 * records named in `listing` (default: all). `override(url, call)` replaces a
 * reply; `listingAt(index)` can change the listing between its two reads.
 */
const world = (records = [], options = {}) => {
  const byId = new Map(records.map((record) => [record.id, record]));
  const calls = [];
  let listings = 0;
  const request = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const reply = options.override?.(url, calls.length);
    if (reply) return reply();
    if (url.pathname === `/v9/projects/${projectId}`) {
      const read = calls.filter((call) => call.url.pathname.startsWith("/v9/")).length;
      return Response.json(options.project?.(read) ?? {
        id: projectId, accountId: teamId, ssoProtection: { deploymentType: "preview" },
      });
    }
    if (url.pathname === "/v7/deployments") {
      const entries = options.listingAt?.(listings) ?? (options.listing ?? [...byId.keys()]).map((id) => listed(byId.get(id)));
      listings += 1;
      return Response.json({
        deployments: entries, pagination: options.pagination ?? { count: entries.length, next: null, prev: null },
      });
    }
    if (url.pathname.startsWith("/v13/deployments/")) {
      const record = byId.get(url.pathname.slice(17));
      return record ? Response.json(record) : notFound();
    }
    throw new Error("unexpected read");
  };
  return { request, calls };
};

const read = (api, overrides = {}) =>
  readClosedDeploymentInventory({ desired, approval, accessToken, request: api.request, ...overrides });

const approvedRecord = deployment(approvedId, { createdAt: 1_765_000_000_500 });

test("inventories every deployment of the exact ref, oldest first, deeply frozen", async () => {
  const records = [
    approvedRecord,
    // Same-SHA siblings: a redeploy and a failed build, both explicitly this PR.
    deployment("dpl_sibling", { createdAt: 1_765_000_000_500 }),
    deployment("dpl_failed", { createdAt: 1_765_000_000_900, state: "ERROR" }),
    // Older heads of the same PR in every terminal state.
    deployment("dpl_old", { head: sha("b"), createdAt: 1_764_000_000_000, state: "CANCELED" }),
    deployment("dpl_Upper", { head: sha("c"), createdAt: 1_764_000_000_000 }),
  ];
  const api = world(records);
  const result = await read(api);
  assert.deepEqual(result, {
    deployments: [
      { id: "dpl_Upper", head: sha("c"), createdAt: 1_764_000_000_000, state: "READY" },
      { id: "dpl_old", head: sha("b"), createdAt: 1_764_000_000_000, state: "CANCELED" },
      { id: "dpl_approved", head: sha("a"), createdAt: 1_765_000_000_500, state: "READY" },
      { id: "dpl_sibling", head: sha("a"), createdAt: 1_765_000_000_500, state: "READY" },
      { id: "dpl_failed", head: sha("a"), createdAt: 1_765_000_000_900, state: "ERROR" },
    ],
    approved: "present",
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.deployments));
  assert.ok(result.deployments.every((entry) => Object.isFrozen(entry)));
  assert.ok(result.deployments.every((entry) => Object.keys(entry).join() === "id,head,createdAt,state"));
  const text = JSON.stringify(result);
  for (const secret of [accessToken, "vercel.app", teamId, projectId]) assert.ok(!text.includes(secret));
  // Listing order does not change the result.
  const reversed = world(records, { listing: records.map((record) => record.id).reverse() });
  assert.deepEqual(await read(reversed), result);
});

test("reads only the fixed project and team, with the token, in a fixed order", async () => {
  const api = world([approvedRecord, deployment("dpl_b", { head: sha("b") }), deployment("dpl_a", { head: sha("b") })]);
  assert.ok(await read(api));
  assert.deepEqual(api.calls.map(({ url }) => url.pathname), [
    `/v9/projects/${projectId}`,
    "/v7/deployments",
    "/v13/deployments/dpl_approved",
    "/v13/deployments/dpl_a",
    "/v13/deployments/dpl_b",
    "/v7/deployments",
    `/v9/projects/${projectId}`,
  ]);
  for (const { url, init } of api.calls) {
    assert.equal(url.origin, "https://api.vercel.com");
    assert.equal(url.searchParams.get("teamId"), teamId);
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${accessToken}`);
  }
  const lists = api.calls.filter(({ url }) => url.pathname === "/v7/deployments");
  for (const { url } of lists) {
    assert.deepEqual(Object.fromEntries(url.searchParams), { projectId, teamId, branch: ref, limit: "100" });
  }
});

test("an absent approved deployment needs its own deployment-specific not-found", async () => {
  const older = deployment("dpl_old", { head: sha("b"), state: "ERROR" });
  const api = world([older]);
  assert.deepEqual(await read(api), {
    deployments: [{ id: "dpl_old", head: sha("b"), createdAt: older.createdAt, state: "ERROR" }],
    approved: "absent",
  });
  assert.ok(api.calls.some(({ url }) => url.pathname === `/v13/deployments/${approvedId}`));
  assert.deepEqual(await read(world()), { deployments: [], approved: "absent" });
  for (const reply of [
    () => new Response(null, { status: 404 }),
    () => Response.json({ error: { code: "not_found", message: "Deployment not found", deploymentId:"dpl_other" } }, {status:404}),
    () => Response.json({ error: { code: "not_found", message: "Project not found" } }, { status: 404 }),
    () => Response.json({ error: { code: "forbidden", message: "Deployment not found" } }, { status: 404 }),
    () => Response.json({ error: { code: "not_found", message: "Deployment not found" }, extra: 1 }, { status: 404 }),
    () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 500 }),
    () => Response.json({ error: { code: "not_found", message: "Deployment not found" } }),
  ]) {
    const override = (url) => url.pathname === `/v13/deployments/${approvedId}` ? reply : undefined;
    assert.equal(await read(world([older], { override })), undefined);
  }
});

test("the approved deployment must be listed exactly when it exists", async () => {
  // Present by ID but missing from the listing.
  assert.equal(await read(world([approvedRecord], { listing: [] })), undefined);
  // Listed but not found by ID.
  assert.equal(await read(world([], { listingAt: () => [listed(approvedRecord)] })), undefined);
  // Any other listed deployment must exist by ID.
  const ghost = listed(deployment("dpl_ghost"));
  assert.equal(await read(world([approvedRecord], { listingAt: () => [listed(approvedRecord), ghost] })), undefined);
});

test("ownership needs this PR's explicit ID, except the approved ID at the approved head", async () => {
  const withoutPr = deployment(approvedId, { noPr: true });
  assert.equal((await read(world([withoutPr]))).approved, "present");
  const nullPr = deployment(approvedId, { noPr: true });
  nullPr.gitSource.prId = null;
  assert.equal((await read(world([nullPr]))).approved, "present");
  for (const records of [
    // The approved ID at another head.
    [deployment(approvedId, { noPr: true, head: sha("b") })],
    // A same-SHA sibling without a PR ID.
    [approvedRecord, deployment("dpl_sibling", { noPr: true })],
    // An old head without a PR ID: the branch alone never proves ownership.
    [deployment("dpl_old", { noPr: true, head: sha("b") })],
    // Branch reuse by another PR, at another or the same head.
    [deployment("dpl_reuse", { prId: 99, head: sha("d") })],
    [approvedRecord, deployment("dpl_reuse", { prId: 99 })],
    // The approved ID at another head, even with this PR's ID.
    [deployment(approvedId, { head: sha("b") })],
    // A mismatched PR ID always refuses, even on the approved ID.
    [deployment(approvedId, { prId: 46 })],
    [deployment(approvedId, { prId: "45" })],
    [deployment(approvedId, { prId: 45.5 })],
  ]) {
    assert.equal(await read(world(records)), undefined, JSON.stringify(records.map((record) => record.gitSource)));
  }
});

test("refuses any direct record outside the exact owned terminal GitHub preview", async () => {
  const base = deployment("dpl_old", { head: sha("b") });
  const changes = {
    id: { id: "dpl_other" },
    projectId: { projectId: "prj_other" },
    ownerId: { ownerId: "team_other" },
    production: { target: "production" },
    staging: { target: "staging" },
    "missing target": { target: undefined },
    "custom environment": { customEnvironment: { id: "env_x" } },
    public: { public: true },
    "public unknown": { public: undefined },
    type: { type: "STATIC" },
    building: { readyState: "BUILDING" },
    queued: { readyState: "QUEUED" },
    deleted: { readyState: "DELETED" },
    "state contradiction": { state: "ERROR" },
    "seconds timestamp": { createdAt: 1_765_000_000 },
    "negative timestamp": { createdAt: -1 },
    "fractional timestamp": { createdAt: 1_765_000_000_000.5 },
    "text timestamp": { createdAt: "1765000000000" },
    "missing timestamp": { createdAt: undefined },
    "created contradiction": { created: 1 },
    "branch alias url": { url: "workspace-git-feat-pr-45.vercel.app" },
    "foreign url": { url: "example.com" },
    gitlab: { gitSource: { ...base.gitSource, type: "gitlab" } },
    "no git source": { gitSource: undefined },
    "other repository": { gitSource: { ...base.gitSource, repoId: 1 } },
    "other ref": { gitSource: { ...base.gitSource, ref: "feat/pr-46" } },
    "short sha": { gitSource: { ...base.gitSource, sha: "b".repeat(7) }, meta: { githubCommitRef: ref } },
    "uppercase sha": { gitSource: { ...base.gitSource, sha: "B".repeat(40) }, meta: { githubCommitRef: ref } },
    "meta sha": { meta: { ...base.meta, githubCommitSha: sha("c") } },
    "meta ref": { meta: { ...base.meta, githubCommitRef: "feat/pr-46" } },
    "meta repository": { meta: { ...base.meta, githubRepoId: "1" } },
    "meta pr": { meta: { ...base.meta, githubPrId: "46" } },
    "meta org": { meta: { ...base.meta, githubCommitOrg: "someone-else" } },
    "meta repo": { meta: { ...base.meta, githubCommitRepo: "fork" } },
    "meta not object": { meta: "x" },
    "git repo": { gitRepo: { type: "github", repoId: 1 } },
  };
  // The baseline itself is accepted, also without optional metadata.
  assert.ok(await read(world([approvedRecord, base], { listingAt: () => [listed(approvedRecord), minimal(base)] })));
  const bare = { ...base, meta: { githubCommitRef: ref } };
  delete bare.source;
  delete bare.url;
  assert.ok(await read(world([approvedRecord, bare], { listingAt: () => [listed(approvedRecord), minimal(base)] })));
  for (const [name, change] of Object.entries(changes)) {
    const record = { ...base, ...change };
    for (const [key, value] of Object.entries(change)) if (value === undefined) delete record[key];
    // A minimal listing entry, so only the direct read can refuse.
    const entry = minimal(base);
    assert.equal(
      await read(world([approvedRecord, record], { listingAt: () => [listed(approvedRecord), entry] })),
      undefined,
      name,
    );
  }
  // Matching optional metadata is accepted.
  const agreeing = { ...base, meta: { ...base.meta, githubCommitOrg: "Deskohub", githubCommitRepo: "deskohub-site" },
    gitRepo: { type: "github", repoId: repositoryId }, created: base.createdAt };
  assert.ok(await read(world([approvedRecord, agreeing], { listingAt: () => [listed(approvedRecord), listed(base)] })));
});

test("the deployment source metric neither grants nor denies ownership", async () => {
  const prior = deployment("dpl_prior", { head: sha("b"), source: "api-trigger-git-deploy" });
  const inventory = await read(world([approvedRecord, prior], {
    listingAt: index => [
      { ...listed(approvedRecord), source: index === 0 ? "cli" : "git" },
      { ...listed(prior), id: prior.id, gitSource: prior.gitSource, source: "git" },
    ],
  }));
  assert.deepEqual(inventory?.deployments.map(entry => entry.id), [prior.id, approvedId]);
  for (const other of [
    deployment("dpl_other", { prId: 99 }),
    deployment("dpl_related", { noPr: true }),
    deployment("dpl_missing", { gitSource: undefined }),
  ]) {
    assert.equal(await read(world([approvedRecord, { ...other, source: "git" }])), undefined);
  }
});

test("a second ID or conflicting Git identity on either branch listing blocks cleanup", async () => {
  const entry = listed(approvedRecord);
  const github = approvedRecord.gitSource;
  for (const change of [
    { id: "dpl_other" }, { gitSource: null }, { gitSource: {} },
    ...[{ type: "gitlab" }, { repoId: 0 }, { ref: "sibling" }, { sha: sha("d") }, { prId: 99 }, { prId: "45" }]
      .map(fields => ({ gitSource: { ...github, ...fields } })),
  ]) {
    for (const altered of [0, 1]) {
      const api = world([approvedRecord], {
        listingAt: index => [{ ...entry, ...(altered === index ? change : {}) }],
      });
      assert.equal(await read(api), undefined);
    }
    const api = world([approvedRecord], { listingAt: () => [{ ...entry, ...change }] });
    assert.equal(await read(api), undefined);
  }
});

test("refuses a listing entry that contradicts the direct read", async () => {
  const base = deployment("dpl_old", { head: sha("b") });
  const entry = listed(base);
  for (const change of [
    { public:true }, { customEnvironment:{id:"env_other"} }, { ownerId:"team_other" },
    { state: "BUILDING" }, { readyState: "ERROR" }, { createdAt: base.createdAt + 1 }, { created: 1 },
    { url: "workspace-other.vercel.app" }, { type: "STATIC" }, { id: "dpl_other" },
    { meta: { ...entry.meta, githubCommitSha: sha("c") } },
    { meta: { ...entry.meta, githubPrId: "99" } },
    { meta: { ...entry.meta, githubCommitOrg: "someone-else" } },
  ]) {
    const api = world([approvedRecord, base], { listingAt: () => [listed(approvedRecord), { ...entry, ...change }] });
    assert.equal(await read(api), undefined, JSON.stringify(change));
  }
});

test("refuses an incomplete, ambiguous or malformed listing", async () => {
  const records = [approvedRecord];
  for (const pagination of [
    { count: 1, next: 1_765_000_000_000, prev: null },
    { count: 1, next: null, prev: 1_765_000_000_000 },
    { count: 2, next: null, prev: null },
    { count: 1, next: null },
    { next: null, prev: null },
  ]) {
    assert.equal(await read(world(records, { pagination })), undefined, JSON.stringify(pagination));
  }
  const entry = listed(approvedRecord);
  for (const entries of [
    [entry, entry],
    [entry, { ...listed(deployment("dpl_other")), meta: { ...entry.meta, githubCommitRef: "feat/pr-46" } }],
    [{ ...entry, projectId: "prj_other" }],
    [{ ...entry, target: "production" }],
    [{ ...entry, uid: "not-a-deployment" }],
    [{ ...entry, meta: { ...entry.meta, githubRepoId: "1" } }],
    [null],
  ]) {
    assert.equal(await read(world(records, { listingAt: () => entries })), undefined, JSON.stringify(entries));
  }
  const many = Array.from({ length: 101 }, (_, index) => deployment(`dpl_n${index}`));
  assert.equal(await read(world([approvedRecord, ...many])), undefined);
  for (const reply of [
    () => new Response(null, { status: 500 }),
    () => new Response(null, { status: 403 }),
    () => Response.json({ error: { code: "forbidden" } }, { status: 404 }),
    () => new Response("not json"),
    () => Response.json({ error: {}, deployments: [], pagination: { count: 0, next: null, prev: null } }),
    () => Response.json({ deployments: {}, pagination: { count: 0, next: null, prev: null } }),
  ]) {
    const override = (url) => url.pathname === "/v7/deployments" ? reply : undefined;
    assert.equal(await read(world(records, { override })), undefined);
  }
});

test("refuses drift of the listing or the project during the inventory", async () => {
  const old = deployment("dpl_old", { head: sha("b") });
  const late = deployment("dpl_late", { head: sha("c") });
  for (const listingAt of [
    // A deployment appears, disappears or changes state between the two listings.
    (index) => index === 0 ? [listed(approvedRecord), listed(old)] : [listed(approvedRecord), listed(old), listed(late)],
    (index) => index === 0 ? [listed(approvedRecord), listed(old)] : [listed(approvedRecord)],
    (index) => [listed(approvedRecord), index === 0 ? listed(old) : { ...listed(old), url: "workspace-moved.vercel.app" }],
  ]) {
    assert.equal(await read(world([approvedRecord, old, late], { listingAt })), undefined);
  }
  for (const changedRead of [1, 2]) {
    const api = world([approvedRecord], {
      project: (read) => read === changedRead ? { id: projectId, accountId: teamId, ssoProtection: null } : undefined,
    });
    assert.equal(await read(api), undefined);
    if (changedRead === 1) assert.equal(api.calls.length, 1);
  }
  for (const project of [
    { id: "prj_other", accountId: teamId, ssoProtection: { deploymentType: "preview" } },
    { id: projectId, accountId: "team_other", ssoProtection: { deploymentType: "preview" } },
  ]) {
    assert.equal(await read(world([approvedRecord], { project: () => project })), undefined);
  }
});

test("refuses wrong provider responses without leaking them", async () => {
  const huge = "x".repeat(2 * 1024 * 1024 + 1);
  const redirected = () => {
    const response = Response.json(approvedRecord);
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  const elsewhere = () => {
    const response = Response.json(approvedRecord);
    Object.defineProperty(response, "url", { value: "https://example.test/v13/deployments/dpl_approved" });
    return response;
  };
  for (const reply of [
    () => new Response(huge),
    () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(huge));
        controller.close();
      },
    })),
    () => new Response("{"),
    () => Response.json([approvedRecord]),
    () => ({ status: 200, json: async () => approvedRecord }),
    redirected,
    elsewhere,
    () => {
      throw new Error(accessToken);
    },
  ]) {
    for (const path of [`/v13/deployments/${approvedId}`, "/v7/deployments", `/v9/projects/${projectId}`]) {
      const override = (url) => url.pathname === path ? reply : undefined;
      assert.equal(await read(world([approvedRecord], { override })), undefined, path);
    }
  }
});

test("untrusted input is refused without any request", async () => {
  const api = world([approvedRecord]);
  const tampered = structuredClone(desired);
  tampered.branch.vercel_git_branch = "feat/pr-46";
  const otherPr = { ...approval, pr_number: "46" };
  const staleHead = { ...approval, head_sha: sha("b") };
  const otherRef = { ...approval, head_ref: "feat/pr-46" };
  for (const overrides of [
    { [Symbol("scope")]: "other" },
    { ownerId:"team_other" },
    { desired: tampered },
    { desired: undefined },
    { desired: { ...desired, extra: true } },
    { approval: undefined },
    { approval: otherPr },
    { approval: staleHead },
    { approval: otherRef },
    { approval: { ...approval, vercel_deployment_id: "not-a-deployment" } },
    { accessToken: "" },
    { accessToken: "bad token\n" },
    { accessToken: undefined },
    { request: undefined },
    { request: "fetch" },
  ]) {
    assert.equal(await read(api, overrides), undefined, JSON.stringify(Object.keys(overrides)));
  }
  assert.equal(await readClosedDeploymentInventory(), undefined);
  assert.equal(await readClosedDeploymentInventory({}), undefined);
  assert.equal(await readClosedDeploymentInventory(null), undefined);
  let accessed=false;
  assert.equal(await readClosedDeploymentInventory({
    get desired(){accessed=true;return desired;},approval, accessToken, request:api.request,
  }),undefined);
  assert.equal(accessed,false);
  assert.equal(api.calls.length, 0);
});

const priorHead = (id = "dpl_before", commit = "b") => ({
  head_sha: sha(commit), deployment_id: id, image_digest: "sha256:" + "1".repeat(64),
  database_branch_id: approval.neon_branch_id, writer_endpoint: "d".repeat(64),
  callback_origin_digest: sha(commit).padEnd(64,"0"),
});
const updated = (api, history) =>
  readUpdatedDeploymentInventory({ desired, approval, accessToken, request: api.request }, history);

test("an expired historical deployment needs its own direct absence under project protection", async () => {
  const prior = priorHead();
  const older = priorHead("dpl_oldest", "c");
  const api = world([approvedRecord, deployment(prior.deployment_id, { head: prior.head_sha })]);
  const result = await updated(api, [older, prior]);
  assert.deepEqual(result, await read(world([approvedRecord, deployment(prior.deployment_id, { head: prior.head_sha })])));
  assert.ok(result?.deployments.length === 2);
  assert.deepEqual(api.calls.map(({ url }) => url.pathname), [
    `/v9/projects/${projectId}`, "/v7/deployments", "/v13/deployments/dpl_approved",
    "/v13/deployments/dpl_before", "/v13/deployments/dpl_oldest", "/v7/deployments", `/v9/projects/${projectId}`,
  ]);
  assert.equal(await updated(world([
    approvedRecord, deployment(older.deployment_id, { head: older.head_sha }),
  ], {listing:[approvedId]}), [older]), undefined);
  const empty = await updated(world([]), [older, prior]);
  assert.deepEqual(empty, {approved:"absent", deployments:[]});
  for (const status of [403, 404, 500]) {
    const override = (url) => url.pathname.endsWith("/" + older.deployment_id)
      ? () => new Response(null, {status}) : undefined;
    assert.equal(await updated(world([approvedRecord], {override}), [older]), undefined);
  }
});

test("a deployment created before the PR keeps its original approval across later pushes", async () => {
  const prior = priorHead();
  const older = priorHead("dpl_oldest", "c");
  const history = [older, prior];
  const known = history.map(head => deployment(head.deployment_id, { head: head.head_sha, noPr: true }));
  known[1].gitSource.prId = null;
  const records = [deployment(approvedId, { noPr: true }), ...known];
  const result = await updated(world(records), history);
  assert.deepEqual(result?.deployments.map(({ id, head }) => [id, head]), [
    [approvedId, approval.head_sha], [prior.deployment_id, prior.head_sha], [older.deployment_id, older.head_sha],
  ]);
  for (const other of [
    deployment("dpl_other", { head: older.head_sha, noPr: true }),
    deployment("dpl_other", { head: prior.head_sha, noPr: true }),
  ]) assert.equal(await updated(world([...records, other]), history), undefined);
  for (const head of [prior.head_sha, approval.head_sha, sha("e")]) {
    const switched = deployment(older.deployment_id, { head, noPr: true });
    assert.equal(await updated(world([approvedRecord, switched]), history), undefined);
  }
  known[0].meta.githubPrId = "46";
  assert.equal(await updated(world(records), history), undefined);
});

test("a previous frontend must still be the same approved ready deployment of this PR", async () => {
  const prior = priorHead();
  for (const override of [
    { head: sha("e") }, { state: "ERROR" }, { state: "CANCELED" }, { noPr: true, state: "ERROR" }, { prId: 46 },
  ]) {
    const other = deployment(prior.deployment_id, { head: prior.head_sha, ...override });
    assert.equal(await updated(world([approvedRecord, other]), [prior]), undefined);
  }
  const api = world([approvedRecord]);
  for (const history of [null, undefined, [], {}, [prior, prior], [priorHead(approvedId)],
    [priorHead("dpl_other", "a")], [{ ...prior, database_branch_id: "br-another" }],
    [{ ...prior, deployment_id: "dpl_other/another" }]]) {
    assert.equal(await updated(api, history), undefined);
  }
  assert.equal(api.calls.length, 0);
});

test("the historical IDs and heads are copied before the first metadata request", async () => {
  const prior = priorHead();
  const api = world([approvedRecord, deployment(prior.deployment_id, { head: sha("e") })]);
  const check = updated(api, [prior]);
  prior.head_sha = sha("e");
  prior.deployment_id = "dpl_different";
  assert.equal(await check, undefined);
});
