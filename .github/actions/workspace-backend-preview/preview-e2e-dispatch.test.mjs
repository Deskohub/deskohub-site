import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { dispatchPreviewE2E } from "./preview-e2e-dispatch.mjs";
import {
  coverageTarget,
  dispatchFixture,
  dispatchToken,
  dispatchUrl,
  githubToken,
  workflowSha,
} from "./preview-e2e-dispatch.test-utils.mjs";

const consoleMethods = ["log", "info", "warn", "error", "debug", "trace"];
let logged;
let saved;
beforeEach(() => {
  logged = [];
  saved = consoleMethods.map((name) => console[name]);
  for (const name of consoleMethods) console[name] = (...args) => logged.push(args);
});
afterEach(() => {
  consoleMethods.forEach((name, index) => { console[name] = saved[index]; });
  assert.deepEqual(logged, []);
});

const paths = (fixture) => fixture.calls.map(({ url, init }) => init.method + " " + url.replace(/^.*?deskohub-site\//, ""));

/** Asserts no request, no approval and no result for one input. */
async function refused(change) {
  const fixture = dispatchFixture();
  const input = change(fixture.input) ?? fixture.input;
  assert.equal(await dispatchPreviewE2E(input), undefined);
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.authorizations(), 0);
}

test("one approved dispatch is sent once, read back and returned frozen", async () => {
  const fixture = dispatchFixture();
  const result = await dispatchPreviewE2E(fixture.input);
  assert.deepEqual(result, { run_id: "4242" });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(paths(fixture), [
    "GET actions/workflows/workspace-e2e.yml",
    "GET branches/main",
    "GET actions/workflows/workspace-e2e.yml",
    "GET branches/main",
    "POST actions/workflows/987/dispatches",
    "GET actions/runs/4242",
    "GET actions/workflows/workspace-e2e.yml",
    "GET branches/main",
  ]);
  assert.equal(fixture.authorizations(), 1);
  assert.equal(fixture.posts.length, 1);
  const [{ url, init, body }] = fixture.posts;
  assert.equal(url, dispatchUrl);
  assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + dispatchToken,
    "Content-Type": "application/json",
    "User-Agent": "Deskohub-Workspace-Preview",
    "X-GitHub-Api-Version": "2026-03-10",
  });
  assert.deepEqual(body, {
    ref: "main",
    inputs: {
      sha: fixture.target.head_sha,
      url: "https://deskohub-workspace-abc123.vercel.app",
      ref: "feature/preview",
      flows: "payments,admin",
      preview_pr: "51",
      preview_deployment: "dpl_requested51",
      preview_generation: "e".repeat(64),
      preview_target: fixture.key,
      preview_history: "c".repeat(64),
      preview_intent: "3",
    },
  });
  assert.equal(init.body, JSON.stringify(body));
  for (const { init: read } of fixture.calls.filter(({ init: call }) => call.method === "GET")) {
    assert.equal(read.headers.Authorization, "Bearer " + githubToken);
  }
});

test("the approval is asked only after the workflow and branch reads", async () => {
  const fixture = dispatchFixture();
  let seen;
  fixture.hooks.authorize = () => { seen = paths(fixture); return true; };
  await dispatchPreviewE2E(fixture.input);
  assert.deepEqual(seen, ["GET actions/workflows/workspace-e2e.yml", "GET branches/main"]);
});

test("malformed input never reads, asks or dispatches", async () => {
  const fields = Object.keys(dispatchFixture().input);
  for (const field of fields) {
    await refused((input) => { delete input[field]; });
    await refused((input) => { input[field] = undefined; });
  }
  await refused((input) => { input.extra = "x"; });
  for (const value of [undefined, null, "x", [], new Proxy({}, {})]) {
    assert.equal(await dispatchPreviewE2E(value), undefined);
  }
  await refused((input) => new Proxy(input, {}));
  await refused((input) => Object.assign(Object.create({ marker: 1 }), input));
  await refused((input) => {
    const copy = { ...input };
    delete copy.flows;
    Object.defineProperty(copy, "flows", { enumerable: true, get: () => "payments,admin" });
    return copy;
  });
  await refused((input) => { input[Symbol("hidden")] = 1; });

  const replacements = {
    target: [{ ...coverageTarget(), extra: "1" }, { ...coverageTarget(), head_sha: "B".repeat(40) },
      { ...coverageTarget(), environment_id: coverageTarget("52").environment_id }, new Proxy(coverageTarget(), {})],
    headRef: ["main", "dependabot/npm/x", "", "a..b", 7, "refs/heads/feature"],
    origin: [
      "https://deskohub-workspace-abc123.vercel.app/",
      "https://deskohub-workspace-abc123.vercel.app/path",
      "https://deskohub-workspace-abc123.vercel.app:443",
      "https://deskohub-workspace-abc123.vercel.app:8443",
      "https://user@deskohub-workspace-abc123.vercel.app",
      "http://deskohub-workspace-abc123.vercel.app",
      "https://deskohub-workspace-git-feature.vercel.app",
      "https://deskohub-workspace-abc123.vercel.app?x=1",
      "https://deskohub-workspace-abc123.vercel.app#x",
      "https://DESKOHUB-workspace-abc123.vercel.app",
      "https://example.com",
      "",
    ],
    flows: ["none", "admin,payments", "", " admin", "nope", ["admin"]],
    workflowId: ["0", "0987", "987.0", "-987", 987, "9007199254740993", "1e3", ""],
    workflowSha: ["D".repeat(40), "d".repeat(39), coverageTarget().head_sha, 1],
    historyDigest: ["C".repeat(64), "c".repeat(63), "g".repeat(64), 1],
    intentGeneration: ["0", "03", "-1", "1.5", 3, "", "9".repeat(21)],
    githubToken: [dispatchToken, "bad token", "", 1],
    dispatchToken: [githubToken, "bad token", "", 1],
    request: [undefined, "fetch", {}],
    authorize: [undefined, true, {}],
  };
  for (const [field, values] of Object.entries(replacements)) {
    for (const value of values) await refused((input) => { input[field] = value; });
  }
});

test("mutating the input after the call changes nothing that is sent", async () => {
  const fixture = dispatchFixture();
  const pending = dispatchPreviewE2E(fixture.input);
  fixture.input.target.head_sha = "f".repeat(40);
  fixture.input.flows = "all";
  fixture.input.origin = "https://elsewhere.vercel.app";
  fixture.input.dispatchToken = "swapped-token";
  fixture.input.authorize = async () => assert.fail("replaced authorizer");
  assert.deepEqual(await pending, { run_id: "4242" });
  const [{ init, body }] = fixture.posts;
  assert.equal(body.inputs.sha, "b".repeat(40));
  assert.equal(body.inputs.flows, "payments,admin");
  assert.equal(body.inputs.url, "https://deskohub-workspace-abc123.vercel.app");
  assert.equal(init.headers.Authorization, "Bearer " + dispatchToken);
});

/** Runs one fixture through a change and expects no result. */
async function fails(arrange, { posted = 0 } = {}) {
  const fixture = dispatchFixture();
  arrange(fixture);
  assert.equal(await dispatchPreviewE2E(fixture.input), undefined);
  assert.equal(fixture.posts.length, posted);
  return fixture;
}

const json = (value, init) => Response.json(value, init);

test("a doubtful workflow or branch stops before the approval", async () => {
  const readCases = [
    ["actions/workflows/workspace-e2e.yml", (fixture) => json({ ...fixture.workflow, id: 988 })],
    ["actions/workflows/workspace-e2e.yml", (fixture) => json({ ...fixture.workflow, state: "disabled_manually" })],
    ["actions/workflows/workspace-e2e.yml", (fixture) => json({ ...fixture.workflow, path: ".github/workflows/other.yml" })],
    ["actions/workflows/workspace-e2e.yml", (fixture) => json(fixture.workflow, { headers: { link: "<x>; rel=\"next\"" } })],
    ["actions/workflows/workspace-e2e.yml", () => new Response("{}", { status: 500 })],
    ["actions/workflows/workspace-e2e.yml", () => new Response("{", { status: 200 })],
    ["actions/workflows/workspace-e2e.yml", () => { throw new Error("offline " + githubToken); }],
    ["actions/workflows/workspace-e2e.yml", (fixture) => {
      const response = json(fixture.workflow);
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    }],
    ["actions/workflows/workspace-e2e.yml", (fixture) => {
      const response = json(fixture.workflow);
      Object.defineProperty(response, "url", { value: "https://api.github.com/elsewhere" });
      return response;
    }],
    ["branches/main", (fixture) => json({ ...fixture.branch, commit: { sha: "a".repeat(40) } })],
    ["branches/main", (fixture) => json({ ...fixture.branch, name: "Main" })],
    ["branches/main", (fixture) => json({ ...fixture.branch, protected: false })],
    ["branches/main", (fixture) => json({ ...fixture.branch, protected: "true" })],
    ["branches/main", (fixture) => json(fixture.branch, { headers: { link: "<x>; rel=\"next\"" } })],
    ["branches/main", () => new Response("x".repeat(2 * 1024 * 1024), { status: 200 })],
    ["branches/main", () => new Response(null, { status: 204 })],
  ];
  for (const [path, replace] of readCases) {
    const fixture = await fails((fixture) => {
      fixture.hooks.read = (key) => key === path ? replace(fixture) : undefined;
    });
    assert.equal(fixture.authorizations(), 0);
  }
});

test("only an approval of exactly true sends the dispatch", async () => {
  for (const answer of [
    () => false, () => "true", () => 1, () => undefined, () => ({}),
    () => { throw new Error("revoked"); }, async () => { throw new Error("revoked"); },
    () => Promise.resolve(false),
  ]) {
    const fixture = await fails((fixture) => { fixture.hooks.authorize = answer; });
    assert.equal(fixture.authorizations(), 1);
  }
});

test("an unclear dispatch reply is never retried or trusted", async () => {
  const withProperty = (response, name, value) => Object.defineProperty(response, name, { value });
  const replies = [
    () => { throw new Error("lost " + dispatchToken); },
    () => new Response(null, { status: 204 }),
    (fixture) => json(fixture.reply, { status: 201 }),
    (fixture) => json(fixture.reply, { status: 422 }),
    (fixture) => withProperty(json(fixture.reply), "redirected", true),
    (fixture) => withProperty(json(fixture.reply), "url", "https://api.github.com/other"),
    () => new Response("x".repeat(2 * 1024 * 1024), { status: 200 }),
    () => new Response("{not json", { status: 200 }),
    () => json([]),
    () => "not a response",
    (fixture) => json({ ...fixture.reply, error: "x" }),
    (fixture) => json({ ...fixture.reply, workflow_run_id: "4242" }),
    (fixture) => json({ ...fixture.reply, workflow_run_id: 0 }),
    (fixture) => json({ ...fixture.reply, workflow_run_id: 4242.5 }),
    (fixture) => json({ ...fixture.reply, workflow_run_id: 2 ** 53 }),
    (fixture) => json({ run_url: fixture.reply.run_url, html_url: fixture.reply.html_url }),
    (fixture) => json({ ...fixture.reply, run_url: fixture.reply.run_url + "/" }),
    (fixture) => json({ ...fixture.reply, run_url: fixture.reply.run_url.replace("4242", "4243") }),
    (fixture) => json({ ...fixture.reply, html_url: fixture.reply.html_url.replace("deskohub-site", "other") }),
    (fixture) => json({ ...fixture.reply, html_url: undefined }),
  ];
  for (const reply of replies) {
    const fixture = await fails((fixture) => { fixture.hooks.dispatch = () => reply(fixture); }, { posted: 1 });
    assert.equal(fixture.calls.filter(({ url }) => url.includes("/runs/")).length, 0);
  }
});

test("the returned run must read back as this first protected dispatch", async () => {
  const sibling = dispatchFixture();
  const otherTarget = { ...coverageTarget(), generation: "f".repeat(64) };
  const runCases = [
    (run) => ({ ...run, id: 4243 }),
    (run) => ({ ...run, run_attempt: 2 }),
    (run) => ({ ...run, workflow_id: 988 }),
    (run) => ({ ...run, head_sha: "a".repeat(40) }),
    (run) => ({ ...run, head_branch: "feature/preview" }),
    (run) => ({ ...run, event: "push" }),
    (run) => ({ ...run, path: ".github/workflows/other.yml" }),
    (run) => ({ ...run, status: "completed", conclusion: "success" }),
    (run) => ({ ...run, repository: { id: 1, owner: { id: 1 } } }),
    // A sibling dispatch at the same workflow SHA for another target or selection.
    (run) => ({ ...run, display_title: "Workspace preview E2E " + "0".repeat(64) + " payments,admin" }),
    (run) => ({ ...run, display_title: run.display_title.replace("payments,admin", "admin") }),
    (run) => ({ ...run, display_title: run.display_title + " " }),
    (run) => ({ ...run, display_title: "x" + run.display_title }),
  ];
  for (const change of runCases) {
    await fails((fixture) => {
      fixture.hooks.read = (key) => key === "actions/runs/4242" ? json(change(fixture.run)) : undefined;
    }, { posted: 1 });
  }
  for (const replace of [
    () => new Response("{}", { status: 404 }),
    () => { throw new Error("offline"); },
    (fixture) => json(fixture.run, { headers: { link: "<x>; rel=\"next\"" } }),
    (fixture) => Object.defineProperty(json(fixture.run), "redirected", { value: true }),
  ]) {
    await fails((fixture) => {
      fixture.hooks.read = (key) => key === "actions/runs/4242" ? replace(fixture) : undefined;
    }, { posted: 1 });
  }
  // The same run read for a sibling target at the same SHA is refused.
  sibling.input.target = otherTarget;
  assert.equal(await dispatchPreviewE2E(sibling.input), undefined);
  assert.equal(sibling.posts.length, 1);
});

test("a workflow or branch that changes during the dispatch is a doubt", async () => {
  for (const [path, change] of [
    ["actions/workflows/workspace-e2e.yml", (fixture) => ({ ...fixture.workflow, state: "disabled_manually" })],
    ["actions/workflows/workspace-e2e.yml", (fixture) => ({ ...fixture.workflow, id: 988 })],
    ["branches/main", (fixture) => ({ ...fixture.branch, commit: { sha: "a".repeat(40) } })],
    ["branches/main", (fixture) => ({ ...fixture.branch, protected: false })],
  ]) {
    await fails((fixture) => {
      fixture.hooks.read = (key) => fixture.posts.length && key === path ? json(change(fixture)) : undefined;
    }, { posted: 1 });
  }
});

test("a failed dispatch never throws, logs or leaks a credential", async () => {
  const fixture = dispatchFixture();
  fixture.hooks.dispatch = () => { throw Object.assign(new Error(dispatchToken), { token: githubToken }); };
  const result = await dispatchPreviewE2E(fixture.input);
  assert.equal(result, undefined);
  const odd = dispatchFixture();
  odd.hooks.read = () => { throw "thrown string"; };
  assert.equal(await dispatchPreviewE2E(odd.input), undefined);
  const success = dispatchFixture();
  const text = JSON.stringify(await dispatchPreviewE2E(success.input));
  assert.ok(!text.includes(githubToken) && !text.includes(dispatchToken));
  assert.equal(workflowSha, "d".repeat(40));
});

test("the injected functions never receive the credentials as their receiver", async () => {
  const fixture = dispatchFixture();
  const { request, authorize } = fixture.input;
  const receivers = [];
  fixture.input.request = function (...args) { receivers.push(this); return request(...args); };
  fixture.input.authorize = function () { receivers.push(this); return authorize(); };
  assert.deepEqual(await dispatchPreviewE2E(fixture.input), { run_id: "4242" });
  assert.equal(receivers.length, fixture.calls.length + 1);
  assert.ok(receivers.every((receiver) => receiver === undefined));
});

test("a main or workflow change while checking the live E2E permission stops the POST", async () => {
  for (const change of ["head", "protection", "workflow"]) {
    const fixture = dispatchFixture();
    fixture.hooks.authorize = async () => {
      if (change === "head") fixture.branch.commit.sha = "d".repeat(39) + "0";
      if (change === "protection") fixture.branch.protected = false;
      if (change === "workflow") fixture.workflow.state = "disabled_manually";
      return true;
    };
    assert.equal(await dispatchPreviewE2E(fixture.input), undefined);
    assert.deepEqual(fixture.posts.map(() => "posted"), []);
  }
});

test("a generation stays an opaque decimal string beyond JavaScript's safe integer range", async () => {
  const fixture = dispatchFixture();
  const intentGeneration = "9007199254740993";
  const result = await dispatchPreviewE2E({ ...fixture.input, intentGeneration });
  assert.equal(result?.run_id, "4242");
  assert.equal(JSON.parse(fixture.posts[0].init.body).inputs.preview_intent, intentGeneration);
});
