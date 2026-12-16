import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { discoverPreviewDeployment, discoverPreviewDeploymentBinding } from "./discover-vercel.mjs";
import { deploymentEnvironment, repositoryId } from "./target.mjs";

const projectId = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const teamId = "team_MgMQ4MEWijWnYa1R48C2JU5e";
const credentials = {
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
};
const bot = { login: "vercel[bot]" };

/** One synthetic PR preview: its desired environment and Vercel state. */
const preview = ({ number = 45, sha = "b".repeat(40), ref = `feat/pr-${number}`, id = `dpl_pr${number}` } = {}) => {
  const host = `workspace-pr${number}-abc.vercel.app`;
  return {
    number, sha, ref, id, host,
    desired: desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: number, head_sha: sha, head_ref: ref }),
    deployment: {
      id, projectId, ownerId: teamId, target: null, public: false, readyState: "READY", url: host,
      gitSource: { type: "github", repoId: repositoryId, prId: number, ref, sha },
    },
  };
};

const record = (id, sha, created_at = "2026-12-01T00:00:00Z", extra = {}) =>
  ({ id, sha, environment: deploymentEnvironment, creator: bot, created_at, ...extra });
const status = (id, state, url, created_at = "2026-12-01T00:01:00Z", extra = {}) =>
  ({ id, state, environment_url: url, creator: bot, created_at, ...extra });

/**
 * A transport over synthetic GitHub records, per-record statuses, and Vercel
 * deployments by host. `fail` maps a path to a response override.
 */
function transport({ records = {}, statuses = {}, deployments = {}, fail = {} } = {}) {
  const calls = [];
  const request = async (input, options) => {
    const url = new URL(input);
    calls.push(`${url.origin}${url.pathname}`);
    if (fail[url.pathname]) return fail[url.pathname]();
    if (url.origin === "https://api.github.com") {
      assert.equal(options.headers.Authorization, `Bearer ${credentials.GH_TOKEN}`);
      assert.equal(url.searchParams.get("page"), "1");
      const prefix = "/repos/Deskohub/deskohub-site/deployments";
      if (url.pathname === prefix) {
        assert.equal(url.searchParams.get("environment"), deploymentEnvironment);
        return Response.json(records[url.searchParams.get("sha")] ?? []);
      }
      const match = url.pathname.match(/\/deployments\/([0-9]+)\/statuses$/);
      assert.ok(match, "Unexpected GitHub lookup");
      return Response.json(statuses[match[1]] ?? []);
    }
    assert.equal(url.origin, "https://api.vercel.com");
    if (url.pathname === "/v2/oauth/access_token") {
      return Response.json({ access_token: "stub-minted-token", token_type: "Bearer" });
    }
    if (url.pathname === `/v9/projects/${projectId}`) {
      return Response.json({ id: projectId, accountId: teamId, ssoProtection: { deploymentType: "preview" } });
    }
    if (url.pathname.startsWith("/v4/aliases/")) return new Response(null, { status: 404 });
    const host = url.pathname.replace("/v13/deployments/", "");
    return deployments[host] ? Response.json(deployments[host]) : new Response(null, { status: 404 });
  };
  return { request, calls };
}

/** GitHub and Vercel agree on one current successful preview. */
const current = (pr = preview(), recordId = 67) => ({
  records: { [pr.sha]: [record(recordId, pr.sha)] },
  statuses: { [recordId]: [status(recordId * 10, "success", `https://${pr.host}`)] },
  deployments: { [pr.host]: pr.deployment },
});

const discover = (pr, options, overrides = {}) =>
  discoverPreviewDeployment({ desired: pr.desired, credentials, request: transport(options).request, ...overrides });

test("returns the exact deployment ID of the current successful Vercel preview", async () => {
  const pr = preview();
  const { request, calls } = transport(current(pr));
  assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials, request }), pr.id);
  assert.ok(calls.includes(`https://api.vercel.com/v13/deployments/${pr.host}`));
  // Vercel's trailing-slash environment URL names the same origin.
  const slash = current(pr);
  slash.statuses[67][0].environment_url = `https://${pr.host}/`;
  assert.equal(await discover(pr, slash), pr.id);
});

test("binds the verified deployment ID to its canonical origin from one lookup", async () => {
  const pr = preview();
  for (const environmentUrl of [`https://${pr.host}`, `https://${pr.host}/`]) {
    const options = current(pr);
    options.statuses[67][0].environment_url = environmentUrl;
    const { request, calls } = transport(options);
    assert.deepEqual(
      await discoverPreviewDeploymentBinding({ desired: pr.desired, credentials, request }),
      { deploymentId: pr.id, origin: `https://${pr.host}` },
    );
    assert.equal(calls.filter((call) => call.endsWith(`/v13/deployments/${pr.host}`)).length, 1);
  }
  // Drift between the two GitHub reads yields no binding either.
  const world = current(pr);
  const { request } = transport(world);
  const read = async (input, init) => {
    if (new URL(input).pathname.startsWith("/v13/deployments/")) {
      world.statuses[67].push(status(671, "success", "https://workspace-pr45-new.vercel.app", "2026-12-02T00:00:00Z"));
    }
    return request(input, init);
  };
  assert.equal(await discoverPreviewDeploymentBinding({ desired: pr.desired, credentials, request: read }), undefined);
  assert.equal(await discoverPreviewDeploymentBinding(), undefined);
});

test("never falls back from the newest record or status to an older success", async () => {
  const pr = preview();
  const url = `https://${pr.host}`;
  const older = { ...current(pr) };
  for (const state of ["pending", "in_progress", "queued", "failure", "error", "inactive"]) {
    // The newest record has not succeeded; an older one has.
    assert.equal(await discover(pr, {
      ...older,
      records: { [pr.sha]: [record(67, pr.sha), record(68, pr.sha, "2026-12-02T00:00:00Z")] },
      statuses: { 67: [status(670, "success", url)], 68: [status(680, state, url, "2026-12-02T00:01:00Z")] },
    }), undefined);
    // The newest status of the newest record has not succeeded.
    assert.equal(await discover(pr, {
      ...older,
      statuses: { 67: [status(670, "success", url), status(671, state, url, "2026-12-01T00:02:00Z")] },
    }), undefined);
  }
  // A record with no bot status yet is not current.
  assert.equal(await discover(pr, { ...older, statuses: {} }), undefined);
  // No record at all.
  assert.equal(await discover(pr, { ...older, records: {} }), undefined);
});

test("orders records and statuses by timestamp with the higher ID breaking ties", async () => {
  const pr = preview();
  const url = `https://${pr.host}`;
  const tie = "2026-12-01T00:01:00Z";
  const base = current(pr);
  assert.equal(await discover(pr, { ...base, statuses: { 67: [status(9, "success", url, tie), status(8, "failure", url, tie)] } }), pr.id);
  assert.equal(await discover(pr, { ...base, statuses: { 67: [status(8, "success", url, tie), status(9, "failure", url, tie)] } }), undefined);
  // Same timestamp in another notation still ties.
  assert.equal(await discover(pr, { ...base, statuses: { 67: [status(8, "success", url, tie), status(9, "pending", url, "2026-12-01T00:01:00.000Z")] } }), undefined);
  const recordTie = {
    ...base,
    records: { [pr.sha]: [record(68, pr.sha), record(67, pr.sha)] },
    statuses: { 67: [status(670, "success", url)], 68: [status(680, "pending", url)] },
  };
  assert.equal(await discover(pr, recordTie), undefined);
  recordTie.statuses = { 67: [status(670, "pending", url)], 68: [status(680, "success", url)] };
  assert.equal(await discover(pr, recordTie), pr.id);
});

test("ignores records and statuses that Vercel did not create", async () => {
  const pr = preview();
  const url = `https://${pr.host}`;
  const base = current(pr);
  const human = { login: "developer" };
  assert.equal(await discover(pr, {
    ...base,
    records: { [pr.sha]: [record(67, pr.sha), record(99, pr.sha, "2026-12-09T00:00:00Z", { creator: human })] },
  }), pr.id);
  assert.equal(await discover(pr, {
    ...base,
    statuses: { 67: [status(670, "success", url), status(671, "failure", url, "2026-12-09T00:00:00Z", { creator: human })] },
  }), pr.id);
  // A human cannot make a record or status current either.
  assert.equal(await discover(pr, {
    ...base,
    statuses: { 67: [status(670, "pending", url), status(671, "success", url, "2026-12-09T00:00:00Z", { creator: human })] },
  }), undefined);
});

test("keeps concurrent pull requests apart", async () => {
  const first = preview({ number: 45, sha: "b".repeat(40) });
  const second = preview({ number: 46, sha: "c".repeat(40) });
  const a = current(first, 67);
  const b = current(second, 68);
  const both = {
    records: { ...a.records, ...b.records },
    statuses: { ...a.statuses, ...b.statuses },
    deployments: { ...a.deployments, ...b.deployments },
  };
  const results = await Promise.all([discover(first, both), discover(second, both)]);
  assert.deepEqual(results, [first.id, second.id]);

  // A record pointing at the other PR's preview is refused by Vercel's Git metadata.
  assert.equal(await discover(first, {
    ...both,
    statuses: { ...both.statuses, 67: [status(670, "success", `https://${second.host}`)] },
  }), undefined);
  // Two PRs at one SHA: the newest record belongs to the other branch.
  const shared = preview({ number: 46, sha: first.sha });
  assert.equal(await discover(first, {
    records: { [first.sha]: [record(67, first.sha), record(68, first.sha, "2026-12-02T00:00:00Z")] },
    statuses: { 67: [status(670, "success", `https://${first.host}`)], 68: [status(680, "success", `https://${shared.host}`, "2026-12-02T00:01:00Z")] },
    deployments: { [first.host]: first.deployment, [shared.host]: shared.deployment },
  }), undefined);
});

test("refuses a deployment whose Vercel metadata conflicts with the desired preview", async () => {
  const pr = preview();
  for (const change of [
    { gitSource: { ...pr.deployment.gitSource, prId: 46 } },
    { gitSource: { ...pr.deployment.gitSource, ref: "feat/other" } },
    { gitSource: { ...pr.deployment.gitSource, sha: "d".repeat(40) } },
    { gitSource: { ...pr.deployment.gitSource, repoId: 1 } },
    { projectId: "prj_other" },
    { readyState: "BUILDING" },
    { target: "production" },
    { public: true },
    { url: "workspace-other.vercel.app" },
    { id: "not-a-deployment" },
  ]) {
    const options = current(pr);
    options.deployments[pr.host] = { ...pr.deployment, ...change };
    assert.equal(await discover(pr, options), undefined, JSON.stringify(change));
  }
  // A Vercel project without preview protection.
  assert.equal(await discover(pr, {
    ...current(pr),
    fail: { [`/v9/projects/${projectId}`]: () => Response.json({ id: projectId, accountId: teamId, ssoProtection: null }) },
  }), undefined);
});

test("refuses environment URLs that are not an exact immutable HTTPS origin, before asking Vercel", async () => {
  const pr = preview();
  for (const url of [
    `http://${pr.host}`,
    `https://${pr.host}/path`,
    `https://${pr.host}?q=1`,
    `https://${pr.host}:8443`,
    `https://${pr.host}//`,
    `https://${pr.host}/#x`,
    `https://${pr.host}.`,
    `HTTPS://${pr.host}`,
    `https://${pr.host.toUpperCase()}`,
    `https://user@${pr.host}`,
    "https://workspace-git-feat-pr-45.vercel.app",
    "https://a.b.vercel.app",
    "https://-workspace.vercel.app",
    "https://workspace-.vercel.app",
    "https://workspace_pr.vercel.app",
    `https://${"a".repeat(64)}.vercel.app`,
    "https://vercel.app",
    "https://xn--wrkspace-8za.vercel.app.example.com",
    "https://preview.example.com",
    "not a url",
    "",
    null,
  ]) {
    const options = current(pr);
    options.statuses[67][0].environment_url = url;
    const { request, calls } = transport(options);
    assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials, request }), undefined, String(url));
    assert.ok(calls.every((call) => !call.startsWith("https://api.vercel.com")), String(url));
  }
});

test("treats unreadable or malformed provider responses as doubt", async () => {
  const pr = preview();
  const deployments = "/repos/Deskohub/deskohub-site/deployments";
  const statuses = `${deployments}/67/statuses`;
  for (const fail of [
    { [deployments]: () => new Response("private", { status: 500 }) },
    { [deployments]: () => new Response("not json") },
    { [deployments]: () => Response.json({ not: "a list" }) },
    { [statuses]: () => new Response(null, { status: 403 }) },
    { [statuses]: () => { throw new Error("network"); } },
    { [`/v13/deployments/${pr.host}`]: () => new Response(null, { status: 404 }) },
    { "/v2/oauth/access_token": () => new Response(null, { status: 401 }) },
  ]) {
    assert.equal(await discover(pr, { ...current(pr), fail }), undefined, Object.keys(fail)[0]);
  }
  const url = `https://${pr.host}`;
  for (const malformed of [
    { records: { [pr.sha]: [record(67, pr.sha), record(67, pr.sha)] } },
    { statuses: { 67: [status(670, "success", url), status(670, "pending", url)] } },
    { statuses: { 67: [status(670, "success", url), { id: 671, state: "pending" }] } },
    { records: { [pr.sha]: [record(67, pr.sha), record(68, "c".repeat(40))] } },
    { records: { [pr.sha]: [record(67, pr.sha), record(68, pr.sha, "2026-12-01T00:00:00Z", { environment: "Production" })] } },
    { records: { [pr.sha]: [record(67, pr.sha), record("68", pr.sha)] } },
    { records: { [pr.sha]: [record(67, pr.sha), record(68, pr.sha, "yesterday")] } },
    { statuses: { 67: [status(670, "success", url), status(671, "failure", url, "later")] } },
    { statuses: { 67: [status(670, "success", url), status(-1, "failure", url)] } },
  ]) {
    assert.equal(await discover(pr, { ...current(pr), ...malformed }), undefined, JSON.stringify(malformed));
  }
});

test("refuses non-canonical input, missing credentials or a missing transport without any request", async () => {
  const pr = preview();
  const { request, calls } = transport(current(pr));
  const tampered = structuredClone(pr.desired);
  tampered.branch.vercel_git_branch = "feat/other";
  const foreign = desiredPreviewEnvironment({ repository_id: 1, pr_number: 45, head_sha: pr.sha, head_ref: pr.ref });
  for (const desired of [undefined, null, {}, tampered, foreign]) {
    assert.equal(await discoverPreviewDeployment({ desired, credentials, request }), undefined);
  }
  for (const key of Object.keys(credentials)) {
    assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials: { ...credentials, [key]: undefined }, request }), undefined);
  }
  assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials: { ...credentials, GH_TOKEN: "bad token\n" }, request }), undefined);
  assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials }), undefined);
  assert.equal(await discoverPreviewDeployment(), undefined);
  assert.deepEqual(calls, []);
});

test("returns nothing but the ID and writes nothing to the console", async () => {
  const pr = preview();
  const secret = credentials.VERCEL_CLIENT_SECRET;
  const original = { log: console.log, error: console.error, warn: console.warn };
  const printed = [];
  for (const method of Object.keys(original)) console[method] = (...args) => printed.push(args);
  try {
    const ok = await discover(pr, current(pr));
    const refused = await discover(pr, {
      ...current(pr),
      fail: { "/repos/Deskohub/deskohub-site/deployments": () => new Response(secret, { status: 500 }) },
    });
    assert.equal(ok, pr.id);
    assert.equal(refused, undefined);
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(printed, []);
});

test("a redeploy during the Vercel lookup supersedes a still-successful origin", async () => {
  const pr = preview();
  const world = current(pr);
  const { request } = transport(world);
  const read = async (input, init) => {
    if (new URL(input).pathname.startsWith("/v13/deployments/")) {
      world.records[pr.sha].push(record(68, pr.sha, "2026-12-02T00:00:00Z"));
      world.statuses[68] = [status(680, "pending", "")];
    }
    return request(input, init);
  };
  assert.equal(await discoverPreviewDeployment({ desired: pr.desired, credentials, request: read }), undefined);
});

const sharedCommit = () => {
  const own = preview();
  const sibling = preview({ number: 46, sha: own.sha });
  const a = current(own, 67);
  const b = current(sibling, 68);
  const records = [a.records[own.sha][0], b.records[own.sha][0]];
  for (const entry of records) entry.ref = own.sha;
  return {
    own, sibling,
    world: {
      records: { [own.sha]: records },
      statuses: { ...a.statuses, ...b.statuses },
      deployments: { ...a.deployments, ...b.deployments },
    },
  };
};

test("a shared SHA selects the newest protected deployment of each PR, regardless of record order", async () => {
  const { own, sibling, world } = sharedCommit();
  for (const ref of [own.sha, sibling.ref, "refs/heads/" + sibling.ref]) {
    world.records[own.sha].find(entry => entry.id === 68).ref = ref;
    world.records[own.sha].reverse();
    assert.deepEqual(await Promise.all([discover(own, world), discover(sibling, world)]), [own.id, sibling.id]);
  }
  const next = preview({ ref: own.ref, id: "dpl_again" });
  const host = "newer-preview.vercel.app";
  world.records[own.sha].push(record(69, own.sha, undefined, { ref: own.sha }));
  world.statuses[69] = [status(690, "success", "https://" + host)];
  world.deployments[host] = { ...next.deployment, url: host };
  assert.equal(await discover(own, world), next.id);
  assert.equal(await discover(sibling, world), sibling.id);
  world.statuses[69][0].state = "pending";
  assert.equal(await discover(own, world), undefined);
  assert.equal(await discover(sibling, world), undefined);
});

test("never skips an ambiguous, conflicting or unprotected same-commit deployment", async () => {
  for (const change of [
    ({ sibling }) => { delete sibling.deployment.gitSource.prId; },
    ({ sibling, own }) => { sibling.deployment.gitSource.prId = own.number; },
    ({ sibling, own }) => { sibling.deployment.gitSource.ref = own.ref; },
    ({ sibling }) => { sibling.deployment.gitSource.repoId = 123; },
    ({ sibling }) => { sibling.deployment.readyState = "BUILDING"; },
    ({ sibling }) => { sibling.deployment.public = true; },
    ({ sibling, own }) => { sibling.deployment.id = own.id; },
    ({ world, own }) => { world.records[own.sha][1].ref = own.ref; },
    ({ world }) => { world.statuses[68][0].state = "failure"; },
    ({ world }) => { world.statuses[68][0].environment_url = "https://branch-git-main.vercel.app"; },
  ]) {
    const pair = sharedCommit();
    change(pair);
    assert.equal(await discover(pair.own, pair.world), undefined, String(change));
  }
});

test("rechecks skipped sibling evidence and the selected record after provider reads", async () => {
  for (const drift of [
    ({ world }) => { world.statuses[68][0].id++; },
    ({ world }) => { world.statuses[68][0].state = "inactive"; },
    ({ world, own }) => { world.records[own.sha].pop(); },
    ({ world, own }) => { world.records[own.sha][1].ref = own.ref; },
    ({ world }) => { world.statuses[67][0].id++; },
  ]) {
    const pair = sharedCommit();
    const { request } = transport(pair.world);
    const read = async (input, init) => {
      if (new URL(input).pathname.endsWith("/" + pair.own.host)) drift(pair);
      return request(input, init);
    };
    assert.equal(await discover(pair.own, pair.world, { request: read }), undefined, String(drift));
  }
});

test("stops after ten candidates without guessing from older records", async () => {
  const own = preview();
  const world = current(own, 1);
  for (let id = 2; id <= 11; id++) {
    const other = preview({ number: id });
    world.records[own.sha].push(record(id, own.sha, undefined, { ref: own.sha }));
    world.statuses[id] = [status(id * 10, "success", "https://" + other.host)];
    world.deployments[other.host] = other.deployment;
  }
  const { request, calls } = transport(world);
  assert.equal(await discover(own, world, { request }), undefined);
  assert.equal(calls.filter(path => path.includes("/v13/deployments/")).length, 10);
});
