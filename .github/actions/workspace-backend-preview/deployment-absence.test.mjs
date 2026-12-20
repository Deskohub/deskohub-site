import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  addSibling,
  branchRef,
  credentials,
  preview,
  record,
  status,
  transport,
  world,
} from "./deployment-absence.test-utils.mjs";
import { verifyNoDeploymentForHead } from "./discover-vercel.mjs";
import { repositoryId } from "./target.mjs";

const repositoryPath = "/repos/Deskohub/deskohub-site";
const deploymentsPath = `${repositoryPath}/deployments`;

const verify = (pr, state, options = {}, overrides = {}) =>
  verifyNoDeploymentForHead({
    desired: pr.desired, credentials, request: transport(state, options).request, ...overrides,
  });

/** A PR, its branch at the head, and another PR's verified preview of the same commit. */
const sharedCommit = (extra = {}) => {
  const own = preview();
  const sibling = preview({ number: 46, sha: own.sha });
  const state = world(own);
  addSibling(state, sibling, 68, extra);
  return { own, sibling, state };
};

test("confirms absence from an empty complete listing bracketed by the exact branch head", async () => {
  const pr = preview();
  const { request, calls } = transport(world(pr));
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials, request }), true);
  const branch = `https://api.github.com${repositoryPath}/git/ref/heads/feat/pr-45`;
  assert.deepEqual(calls.map((call) => call.path === deploymentsPath ? "list" : call.url), [branch, "list", "list", branch]);
  assert.ok(calls.every((call) => call.method === "GET" && call.url.startsWith("https://api.github.com/")));
});

test("encodes each branch segment and requires the exact branch, commit object and head", async () => {
  const pr = preview({ ref: "feat/nested/pr.45_x-y" });
  const { request, calls } = transport(world(pr));
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials, request }), true);
  assert.equal(calls[0].path, `${repositoryPath}/git/ref/heads/feat/nested/pr.45_x-y`);

  for (const change of [
    (body) => { body.object.sha = "c".repeat(40); },
    (body) => { body.object.sha = pr.sha.toUpperCase(); },
    (body) => { body.object.type = "tag"; },
    (body) => { delete body.object; },
    (body) => { body.object = [body.object]; },
    (body) => { body.ref = `refs/heads/${pr.ref}/more`; },
    (body) => { body.ref = pr.ref; },
    (body) => { body.ref = `refs/tags/${pr.ref}`; },
  ]) {
    for (const side of [0, 1]) {
      const state = world(pr);
      let reads = 0;
      const before = (url) => {
        if (url.pathname.includes("/git/ref/") && reads++ === side) {
          state.branches[pr.ref] = structuredClone(state.branches[pr.ref]);
          change(state.branches[pr.ref]);
        }
      };
      assert.equal(await verify(pr, state, { before }), false, `${change} on read ${side}`);
    }
  }
  // GitHub's array answer for a ref prefix, a missing branch, or a page link.
  for (const respond of [
    () => Response.json([branchRef(pr.ref, pr.sha)]),
    () => Response.json({ message: "Not Found" }, { status: 404 }),
    () => Response.json(branchRef(pr.ref, pr.sha), { headers: { link: '<https://api.github.com/x>; rel="next"' } }),
    () => new Response(JSON.stringify(branchRef(pr.ref, pr.sha)).padEnd(1024 * 1024 + 1)),
    () => Response.json(branchRef(pr.ref, pr.sha), { status: 201 }),
    () => new Response(null, { status: 301, headers: { location: "https://example.invalid/" } }),
    () => { throw new TypeError("redirect"); },
    () => "not a response",
  ]) {
    const state = world(pr);
    state.fail[`${repositoryPath}/git/ref/heads/feat/nested/pr.45_x-y`] = respond;
    assert.equal(await verify(pr, state), false, String(respond));
  }
});

test("any deployment record of this ref or PR means a deployment exists, whatever its state", async () => {
  const pr = preview();
  const url = `https://${pr.host}`;
  for (const state of ["success", "pending", "in_progress", "queued", "failure", "error", "inactive"]) {
    for (const ref of [pr.sha, pr.ref, `refs/heads/${pr.ref}`]) {
      const own = world(pr);
      own.records[pr.sha] = [record(67, pr.sha, { ref })];
      own.statuses[67] = [status(670, state, url)];
      own.deployments[pr.host] = pr.deployment;
      assert.equal(await verify(pr, own), false, `${state} ${ref}`);
    }
  }
  // A record without any status yet.
  const bare = world(pr);
  bare.records[pr.sha] = [record(67, pr.sha)];
  assert.equal(await verify(pr, bare), false);
  // A record whose explicit ref names this branch never reaches Vercel.
  const named = world(pr);
  named.records[pr.sha] = [record(67, pr.sha, { ref: pr.ref })];
  named.statuses[67] = [status(670, "success", url)];
  const { request, calls } = transport(named);
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials, request }), false);
  assert.ok(calls.every((call) => !call.url.startsWith("https://api.vercel.com")));
});

test("refuses deployment records that Vercel did not create", async () => {
  const pr = preview();
  const state = world(pr);
  state.records[pr.sha] = [record(67, pr.sha, { creator: { login: "developer" } })];
  assert.equal(await verify(pr, state), false);
  const missing = world(pr);
  missing.records[pr.sha] = [record(67, pr.sha, { creator: null })];
  assert.equal(await verify(pr, missing), false);
  // Beside a verified sibling too.
  const { own, state: shared } = sharedCommit();
  shared.records[own.sha].push(record(70, own.sha, { creator: { login: "github-actions[bot]" } }));
  assert.equal(await verify(own, shared), false);
});

test("ignores another PR's verified preview of the same commit on a distinct branch", async () => {
  for (const ref of [undefined, "feat/pr-46", "refs/heads/feat/pr-46"]) {
    const own = preview();
    const sibling = preview({ number: 46, sha: own.sha });
    const state = world(own);
    addSibling(state, sibling, 68, ref ? { ref } : {});
    const { request, calls } = transport(state);
    assert.equal(await verifyNoDeploymentForHead({ desired: own.desired, credentials, request }), true, String(ref));
    assert.equal(calls.filter((call) => call.path === `/v13/deployments/${sibling.host}`).length, 1);
    // The sibling still sees its own deployment.
    state.branches[sibling.ref] = branchRef(sibling.ref, sibling.sha);
    assert.equal(await verify(sibling, state), false);
  }
  // Two siblings with distinct deployments.
  const { own, state } = sharedCommit();
  addSibling(state, preview({ number: 47, sha: own.sha }), 69);
  assert.equal(await verify(own, state), true);
});

test("never ignores an ambiguous, conflicting, unverified or duplicated same-commit deployment", async () => {
  for (const change of [
    ({ sibling }) => { delete sibling.deployment.gitSource.prId; },
    ({ sibling }) => { sibling.deployment.gitSource.prId = null; },
    ({ sibling }) => { sibling.deployment.gitSource.prId = "46"; },
    ({ sibling, own }) => { sibling.deployment.gitSource.prId = own.number; },
    ({ sibling, own }) => { sibling.deployment.gitSource.ref = own.ref; },
    ({ sibling }) => { sibling.deployment.gitSource.ref = "dependabot/../x"; },
    ({ sibling }) => { sibling.deployment.gitSource.sha = "d".repeat(40); },
    ({ sibling }) => { sibling.deployment.gitSource.repoId = 123; },
    ({ sibling }) => { sibling.deployment.readyState = "BUILDING"; },
    ({ sibling }) => { sibling.deployment.public = true; },
    ({ sibling }) => { sibling.deployment.target = "production"; },
    ({ sibling }) => { sibling.deployment.url = "workspace-other.vercel.app"; },
    ({ state, own }) => { delete state.records[own.sha][0].ref; },
    ({ state, own }) => { state.records[own.sha][0].ref = "feat/other"; },
    ({ state, own }) => { state.records[own.sha][0].ref = own.ref; },
    ({ state, own }) => { state.records[own.sha][0].ref = `refs/heads/${own.ref}`; },
    ({ state, own }) => { state.records[own.sha][0].environment = "Production"; },
    ({ state, own }) => { state.records[own.sha][0].sha = "c".repeat(40); },
    ({ state, own }) => { state.records[own.sha].push(state.records[own.sha][0]); },
    ({ state }) => { state.statuses[68][0].state = "pending"; },
    ({ state }) => { state.statuses[68][0].state = "failure"; },
    ({ state }) => { state.statuses[68].push(status(681, "inactive", "https://x.vercel.app", { created_at: "2026-12-02T00:00:00Z" })); },
    ({ state }) => { state.statuses[68] = []; },
    ({ state }) => { state.statuses[68][0].environment_url = "https://branch-git-feat.vercel.app"; },
    ({ state }) => { state.statuses[68][0].environment_url = "https://workspace-pr46-abc.vercel.app/path"; },
    ({ state, own, sibling }) => {
      // Two GitHub records point at one Vercel deployment.
      state.records[own.sha].push(record(69, own.sha));
      state.statuses[69] = [status(690, "success", `https://${sibling.host}`)];
    },
    ({ state, own }) => {
      // A different deployment that Vercel reports under an existing ID.
      const third = preview({ number: 47, sha: own.sha, id: "dpl_pr46" });
      addSibling(state, third, 69);
    },
  ]) {
    const pair = sharedCommit();
    change(pair);
    assert.equal(await verify(pair.own, pair.state), false, String(change));
  }
  // Without preview protection on the project.
  const { own, state } = sharedCommit();
  state.fail["/v9/projects/prj_7FliQBcbBiBwGaO2JLrigicnXCRd"] = () =>
    Response.json({ id: "prj_7FliQBcbBiBwGaO2JLrigicnXCRd", accountId: "team_MgMQ4MEWijWnYa1R48C2JU5e", ssoProtection: null });
  assert.equal(await verify(own, state), false);
});

test("refuses any provider change between the two samples or after them", async () => {
  for (const drift of [
    ({ state, own }) => { state.records[own.sha].push(record(69, own.sha, { ref: own.ref })); },
    ({ state, own }) => { state.records[own.sha].push(record(69, own.sha, { creator: { login: "developer" } })); },
    ({ state, own }) => { state.records[own.sha].pop(); },
    ({ state, own }) => { state.records[own.sha][0] = { ...state.records[own.sha][0], ref: "feat/pr-46" }; },
    ({ state }) => { state.statuses[68] = [{ ...state.statuses[68][0], id: 681 }]; },
    ({ state }) => { state.statuses[68] = [{ ...state.statuses[68][0], state: "inactive" }]; },
    ({ state }) => { state.statuses[68] = [{ ...state.statuses[68][0], environment_url: "https://workspace-new.vercel.app" }]; },
    ({ state, own }) => { state.branches[own.ref] = branchRef(own.ref, "c".repeat(40)); },
    ({ state, own }) => { delete state.branches[own.ref]; },
  ]) {
    // During the sibling's Vercel lookup: the second sample or branch read sees it.
    const pair = sharedCommit();
    const before = (url) => { if (url.pathname === `/v13/deployments/${pair.sibling.host}`) drift(pair); };
    assert.equal(await verify(pair.own, pair.state, { before }), false, `${drift} during lookup`);
  }
  // The branch moves after every deployment read.
  const pair = sharedCommit();
  let branchReads = 0;
  const before = (url) => {
    if (url.pathname.includes("/git/ref/") && ++branchReads === 2) {
      pair.state.branches[pair.own.ref] = branchRef(pair.own.ref, "c".repeat(40));
    }
  };
  assert.equal(await verify(pair.own, pair.state, { before }), false);
  // A record appears in the second sample of an otherwise empty listing.
  const pr = preview();
  const state = world(pr);
  let listings = 0;
  const appear = (url) => {
    if (url.pathname === deploymentsPath && ++listings === 2) state.records[pr.sha].push(record(67, pr.sha));
  };
  assert.equal(await verify(pr, state, { before: appear }), false);
});

test("requires the complete listing through its last page within the candidate budget", async () => {
  const pr = preview();
  const link = { link: `<https://api.github.com/repositories/${repositoryId}/deployments?page=2>; rel="next"` };
  for (const respond of [
    () => Response.json([], { headers: link }),
    () => Response.json([record(67, pr.sha)], { headers: link }),
    () => Response.json(Array.from({ length: 101 }, (_, index) => record(index + 1, pr.sha))),
    () => new Response("private", { status: 500 }),
    () => new Response("not json"),
    () => Response.json({ not: "a list" }),
    () => { throw new Error("network"); },
  ]) {
    const state = world(pr);
    state.fail[deploymentsPath] = respond;
    assert.equal(await verify(pr, state), false, String(respond));
  }
  // A status page GitHub cannot read is doubt, not success.
  const { own, state } = sharedCommit();
  state.fail[`${deploymentsPath}/68/statuses`] = () => new Response(null, { status: 403 });
  assert.equal(await verify(own, state), false);

  // Ten verified siblings fit; an eleventh record refuses before any more lookups.
  const fit = world(pr);
  for (let number = 46; number < 56; number++) addSibling(fit, preview({ number, sha: pr.sha }), number);
  assert.equal(await verify(pr, fit), true);
  addSibling(fit, preview({ number: 56, sha: pr.sha }), 56);
  const { request, calls } = transport(fit);
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials, request }), false);
  assert.ok(calls.every((call) => !call.url.includes("/statuses") && !call.url.startsWith("https://api.vercel.com")));
});

test("refuses unusable input, credentials or transport without any request", async () => {
  const pr = preview();
  const { request, calls } = transport(world(pr));
  const tampered = structuredClone(pr.desired);
  tampered.branch.vercel_git_branch = "feat/other";
  const foreign = desiredPreviewEnvironment({ repository_id: 1, pr_number: 45, head_sha: pr.sha, head_ref: pr.ref });
  for (const desired of [
    undefined, null, {}, tampered, foreign,
    preview({ ref: "dependabot/npm_and_yarn/x" }).desired,
    preview({ ref: "feat/a..b" }).desired,
    preview({ ref: "feat/x.lock" }).desired,
    preview({ ref: "HEAD" }).desired,
  ]) {
    assert.equal(await verifyNoDeploymentForHead({ desired, credentials, request }), false);
  }
  for (const key of Object.keys(credentials)) {
    assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials: { ...credentials, [key]: undefined }, request }), false);
  }
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials: { ...credentials, GH_TOKEN: "bad token\n" }, request }), false);
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, request }), false);
  assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials, request: "fetch" }), false);
  assert.deepEqual(calls, []);

  // Never the ambient fetch, even when no transport is given.
  const ambient = globalThis.fetch;
  let ambientCalls = 0;
  globalThis.fetch = async () => { ambientCalls++; throw new Error("ambient"); };
  try {
    assert.equal(await verifyNoDeploymentForHead({ desired: pr.desired, credentials }), false);
    assert.equal(await verifyNoDeploymentForHead(), false);
    assert.equal(await verify(pr, world(pr)), true);
    const shared = sharedCommit();
    assert.equal(await verify(shared.own, shared.state), true);
  } finally {
    globalThis.fetch = ambient;
  }
  assert.equal(ambientCalls, 0);
});

test("snapshots the target and credentials before the first request", async () => {
  const { own, sibling, state } = sharedCommit();
  const desired = structuredClone(own.desired);
  const supplied = { ...credentials };
  const { request } = transport(state);
  const swap = async (input, init) => {
    // The caller swaps everything once the check is under way.
    desired.version.head_sha = "c".repeat(40);
    desired.branch.vercel_git_branch = sibling.ref;
    desired.branch.head_ref = sibling.ref;
    desired.resources.pr_number = sibling.number;
    supplied.GH_TOKEN = "swapped-token";
    supplied.VERCEL_CLIENT_SECRET = "swapped-secret";
    return request(input, init);
  };
  assert.equal(await verifyNoDeploymentForHead({ desired, credentials: supplied, request: swap }), true);
});

test("returns only a boolean and writes nothing to the console", async () => {
  const secret = credentials.VERCEL_CLIENT_SECRET;
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  const printed = [];
  for (const method of Object.keys(original)) console[method] = (...args) => printed.push(args);
  try {
    const { own, state } = sharedCommit();
    const results = [await verify(own, state)];
    state.fail[deploymentsPath] = () => new Response(secret, { status: 500 });
    results.push(await verify(own, state));
    state.fail[deploymentsPath] = () => { throw new Error(secret); };
    results.push(await verify(own, state));
    results.push(await verifyNoDeploymentForHead({ desired: own.desired, credentials, request: () => { throw new Error(secret); } }));
    assert.deepEqual(results, [true, false, false, false]);
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(printed, []);
});
