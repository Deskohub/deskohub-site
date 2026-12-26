import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { confirmRequestedDeployment, readPreviewDeploymentProject, requestPreviewDeployment } from "./preview-deployment-request.mjs";
import { ownerId, projectId, repositoryId, teamId } from "./target.mjs";

const projectUrl = `https://api.vercel.com/v9/projects/${projectId}?teamId=${teamId}`;
const createUrl = `https://api.vercel.com/v13/deployments?teamId=${teamId}`;
const ref = "feat/topic";
const sha = "a".repeat(40);
const metadataToken = "stub-metadata-token";
const createToken = "stub-create-token";
const createdAt = Date.UTC(2026, 11, 17);

const desiredFor = (headRef = ref, number = 45) =>
  desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: number, head_sha: sha, head_ref: headRef });

const project = (overrides = {}) => ({
  id: projectId,
  accountId: teamId,
  name: "deskohub-workspace-site",
  rootDirectory: "apps/deskohub-workspace",
  ssoProtection: { deploymentType: "all_except_custom_domains" },
  link: {
    type: "github",
    org: "Deskohub",
    repo: "deskohub-site",
    repoId: repositoryId,
    repoOwnerId: ownerId,
    productionBranch: "main",
    sourceless: false,
  },
  ...overrides,
});
const withLink = (link) => project({ link: { ...project().link, ...link } });

const deployment = (overrides = {}) => ({
  id: "dpl_New123",
  createdAt,
  name: "deskohub-workspace-site",
  ownerId: teamId,
  projectId,
  target: null,
  public: false,
  type: "LAMBDAS",
  readyState: "QUEUED",
  url: "workspace-secret-host.vercel.app",
  source: "cli",
  meta: { githubCommitRef: ref, githubCommitSha: sha, githubRepoId: String(repositoryId) },
  gitSource: { type: "github", repoId: repositoryId, ref, sha, prId: 45 },
  ...overrides,
});
const withSource = (source) => deployment({ gitSource: { ...deployment().gitSource, ...source } });

/** A scripted provider: one reply per call, in order; any extra call fails the test. */
function transport(...replies) {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url: String(url), init });
    const reply = replies[calls.length - 1];
    assert.ok(reply, `unexpected request ${calls.length}`);
    return typeof reply === "function" ? reply() : reply;
  };
  return { request, calls };
}
const json = (body, init) => () => Response.json(body, init);
const reply = (created) => transport(json(project()), created);

function create(options = {}) {
  const log = [];
  const { request, calls } = transport(json(project()), json(deployment()));
  const input = {
    desired: desiredFor(),
    metadataToken,
    createToken,
    request: async (url, init) => {
      log.push(`${init.method ?? "GET"} ${url}`);
      return request(url, init);
    },
    authorize: async () => {
      log.push("authorize");
      return true;
    },
    ...options,
  };
  return { input, calls, log };
}

test("reads only the fixed Workspace project with the metadata token", async () => {
  const { request, calls } = transport(json(project()));
  assert.equal(await readPreviewDeploymentProject({ desired: desiredFor(), accessToken: metadataToken, request }), true);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, projectUrl);
  assert.equal(init.headers.Authorization, `Bearer ${metadataToken}`);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.method ?? "GET", "GET");
});

for (const [name, body] of [
  ["another project name", project({ name: "deskohub-portal" })],
  ["another root directory", project({ rootDirectory: "apps/deskohub-portal" })],
  ["no root directory", project({ rootDirectory: null })],
  ["no Git link", project({ link: undefined })],
  ["a GitLab link", withLink({ type: "gitlab" })],
  ["another organization", withLink({ org: "Other" })],
  ["another repository", withLink({ repo: "deskohub-fork" })],
  ["another repository ID", withLink({ repoId: repositoryId + 1 })],
  ["a string repository ID", withLink({ repoId: String(repositoryId) })],
  ["another owner ID", withLink({ repoOwnerId: ownerId + 1 })],
  ["no owner ID", withLink({ repoOwnerId: undefined })],
  ["this ref as production branch", withLink({ productionBranch: ref })],
  ["another production branch", withLink({ productionBranch: "develop" })],
  ["a sourceless link", withLink({ sourceless: true })],
  ["an unprotected project", project({ ssoProtection: null })],
  ["another team", project({ accountId: "team_other" })],
  ["another project ID", project({ id: "prj_other" })],
  ["an error member", project({ error: { code: "forbidden" } })],
  ["a JSON array", [project()]],
]) {
  test(`refuses ${name}`, async () => {
    const { request } = transport(json(body));
    assert.equal(await readPreviewDeploymentProject({ desired: desiredFor(), accessToken: metadataToken, request }), false);
  });
}

test("accepts a link without a sourceless field", async () => {
  const { request } = transport(json(withLink({ sourceless: undefined })));
  assert.equal(await readPreviewDeploymentProject({ desired: desiredFor(), accessToken: metadataToken, request }), true);
});

const redirected = () => {
  const response = Response.json(project());
  Object.defineProperty(response, "redirected", { value: true });
  return response;
};
const elsewhere = () => {
  const response = Response.json(project());
  Object.defineProperty(response, "url", { value: "https://api.vercel.com/v9/projects/prj_other" });
  return response;
};
const huge = () => new Response(JSON.stringify({ ...project(), pad: "x".repeat(2 * 1024 * 1024) }));

for (const [name, reply] of [
  ["a 404", json(project(), { status: 404 })],
  ["a 201", json(project(), { status: 201 })],
  ["a redirected reply", redirected],
  ["a reply from another URL", elsewhere],
  ["an oversized reply", huge],
  ["invalid JSON", () => new Response("{")],
  ["a non-Response", () => ({ status: 200, ok: true, json: async () => project() })],
  ["a transport error", () => Promise.reject(new Error("socket hang up"))],
]) {
  test(`treats ${name} as unverified`, async () => {
    const { request, calls } = transport(reply);
    assert.equal(await readPreviewDeploymentProject({ desired: desiredFor(), accessToken: metadataToken, request }), false);
    assert.equal(calls.length, 1);
  });
}

const tampered = () => {
  const desired = desiredFor();
  desired.branch.vercel_git_branch = "feat/other";
  return desired;
};
for (const [name, input] of [
  ["no input", undefined],
  ["a non-canonical desired", { desired: tampered() }],
  ["a Dependabot branch", { desired: desiredFor("dependabot/npm_and_yarn/next-16.0.0") }],
  ["a malformed ref", { desired: desiredFor("feat/bad..ref") }],
  ["no request", { request: undefined }],
  ["an empty token", { accessToken: "" }],
  ["a token with spaces", { accessToken: "a b" }],
  ["an extra field", { extra: true }],
]) {
  test(`checks scope before any read: ${name}`, async () => {
    const { request, calls } = transport(json(project()));
    const options = input && { desired: desiredFor(), accessToken: metadataToken, request, ...input };
    assert.equal(await readPreviewDeploymentProject(options), false);
    assert.equal(calls.length, 0);
  });
}

test("rejects accessor and inherited input fields without invoking them", async () => {
  const { request, calls } = transport(json(project()));
  let touched = false;
  const accessor = { desired: desiredFor(), request };
  Object.defineProperty(accessor, "accessToken", { enumerable: true, get: () => ((touched = true), metadataToken) });
  const inherited = Object.assign(Object.create({ accessToken: metadataToken }), { desired: desiredFor(), request });
  assert.equal(await readPreviewDeploymentProject(accessor), false);
  assert.equal(await readPreviewDeploymentProject(inherited), false);
  assert.equal(touched, false);
  assert.equal(calls.length, 0);
});

test("verifies the project, authorizes, then sends one exact preview request", async () => {
  const { input, calls, log } = create();
  const result = await requestPreviewDeployment(input);
  assert.deepEqual(result, { id: "dpl_New123", createdAt, state: "QUEUED" });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(log, [`GET ${projectUrl}`, "authorize", `POST ${createUrl}`]);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${metadataToken}`);
  const { init } = calls[1];
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers.Authorization, `Bearer ${createToken}`);
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), {
    name: "deskohub-workspace-site",
    project: projectId,
    gitSource: { type: "github", repoId: repositoryId, ref, sha },
  });
});

test("binds the request to the canonical copy taken before the first await", async () => {
  const desired = desiredFor();
  const { input, calls } = create({ desired });
  const pending = requestPreviewDeployment(input);
  desired.branch.head_ref = desired.branch.vercel_git_branch = "feat/other";
  desired.version.head_sha = "b".repeat(40);
  assert.ok(await pending);
  assert.deepEqual(JSON.parse(calls[1].init.body).gitSource, { type: "github", repoId: repositoryId, ref, sha });
});

for (const [name, authorize] of [
  ["false", async () => false],
  ["a truthy non-boolean", async () => "true"],
  ["a rejection", async () => Promise.reject(new Error("denied"))],
  ["a synchronous throw", () => {
    throw new Error("denied");
  }],
]) {
  test(`sends nothing when authorization returns ${name}`, async () => {
    const { input, calls } = create({ authorize });
    assert.equal(await requestPreviewDeployment(input), undefined);
    assert.equal(calls.length, 1);
  });
}

test("never asks for authorization when the project does not verify", async () => {
  let asked = false;
  const { request, calls } = transport(json(withLink({ sourceless: true })));
  const result = await requestPreviewDeployment({
    desired: desiredFor(),
    metadataToken,
    createToken,
    request,
    authorize: async () => (asked = true),
  });
  assert.equal(result, undefined);
  assert.equal(asked, false);
  assert.equal(calls.length, 1);
});

for (const [name, change] of [
  ["one token for both reads", { createToken: metadataToken }],
  ["an invalid create token", { createToken: "x y" }],
  ["an invalid metadata token", { metadataToken: 7 }],
  ["no authorization", { authorize: true }],
  ["no request", { request: undefined }],
  ["a Dependabot branch", { desired: desiredFor("dependabot/github_actions/x") }],
  ["a reserved branch", { desired: desiredFor("HEAD") }],
  ["an extra field", { force: true }],
]) {
  test(`checks the request input before any call: ${name}`, async () => {
    const { input, log } = create(change);
    assert.equal(await requestPreviewDeployment(input), undefined);
    assert.deepEqual(log, []);
  });
}

test("never reads an accessor authorization", async () => {
  const { input, log } = create();
  let touched = false;
  Object.defineProperty(input, "authorize", { enumerable: true, get: () => ((touched = true), async () => true) });
  assert.equal(await requestPreviewDeployment(input), undefined);
  assert.equal(touched, false);
  assert.deepEqual(log, []);
});

for (const [name, body] of [
  ["a malformed ID", deployment({ id: "dpl-x" })],
  ["no ID", deployment({ id: undefined })],
  ["another team", deployment({ ownerId: "team_other" })],
  ["another project", deployment({ projectId: "prj_other" })],
  ["another name", deployment({ name: "deskohub-portal" })],
  ["a production target", deployment({ target: "production" })],
  ["no target", deployment({ target: undefined })],
  ["a public deployment", deployment({ public: true })],
  ["no public flag", deployment({ public: undefined })],
  ["a custom environment", deployment({ customEnvironment: { id: "env_x" } })],
  ["another type", deployment({ type: "EDGE" })],
  ["createdAt in seconds", deployment({ createdAt: Math.floor(createdAt / 1000) })],
  ["a fractional createdAt", deployment({ createdAt: createdAt + 0.5 })],
  ["a string createdAt", deployment({ createdAt: String(createdAt) })],
  ["an ERROR state", deployment({ readyState: "ERROR" })],
  ["a CANCELED state", deployment({ readyState: "CANCELED" })],
  ["a BLOCKED state", deployment({ readyState: "BLOCKED" })],
  ["a disagreeing status", deployment({ status: "ERROR" })],
  ["a disagreeing state", deployment({ state: "READY" })],
  ["an error member", deployment({ error: { code: "x" } })],
  ["no Git source", deployment({ gitSource: undefined })],
  ["a GitLab source", withSource({ type: "gitlab" })],
  ["another repository", withSource({ repoId: repositoryId + 1 })],
  ["no repository", withSource({ repoId: undefined })],
  ["another ref", withSource({ ref: "feat/other" })],
  ["no ref", withSource({ ref: undefined })],
  ["another SHA", withSource({ sha: "b".repeat(40) })],
  ["no SHA", withSource({ sha: undefined })],
  ["another PR", withSource({ prId: 46 })],
  ["a string PR", withSource({ prId: "45" })],
  ["another organization", withSource({ org: "Other" })],
  ["contrary meta ref", deployment({ meta: { githubCommitRef: "feat/other" } })],
  ["contrary meta SHA", deployment({ meta: { githubCommitSha: "b".repeat(40) } })],
  ["contrary meta repository", deployment({ meta: { githubRepoId: "1" } })],
  ["contrary meta PR", deployment({ meta: { githubPrId: "46" } })],
  ["non-object meta", deployment({ meta: "x" })],
]) {
  test(`returns nothing for a created deployment with ${name}`, async () => {
    const { input } = create();
    const { request, calls } = reply(json(body));
    assert.equal(await requestPreviewDeployment({ ...input, request }), undefined);
    assert.equal(calls.length, 2);
  });
}

for (const [name, body] of [
  ["a 201", json(deployment(), { status: 201 })],
  ["a 202", json(deployment(), { status: 202 })],
  ["a 409", json({ error: { code: "conflict" } }, { status: 409 })],
  ["a 429", json({ error: { code: "rate_limited" } }, { status: 429 })],
  ["a 500", json({ error: { code: "internal" } }, { status: 500 })],
  ["an empty body", () => new Response("")],
  ["an oversized body", () => new Response(JSON.stringify({ ...deployment(), pad: "x".repeat(2 * 1024 * 1024) }))],
  ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ["a reply from another URL", () => {
    const response = Response.json(deployment());
    Object.defineProperty(response, "url", { value: "https://api.vercel.com/v13/deployments" });
    return response;
  }],
]) {
  test(`never retries after ${name}`, async () => {
    const { input } = create();
    const { request, calls } = reply(body);
    assert.equal(await requestPreviewDeployment({ ...input, request }), undefined);
    assert.deepEqual(calls.map(({ init }) => init.method ?? "GET"), ["GET", "POST"]);
  });
}

for (const [name, body, state] of [
  ["INITIALIZING", deployment({ readyState: "INITIALIZING", status: "INITIALIZING", state: "INITIALIZING" }), "INITIALIZING"],
  ["BUILDING", deployment({ readyState: "BUILDING" }), "BUILDING"],
  ["READY", deployment({ readyState: "READY", status: "READY" }), "READY"],
  ["a string repository ID and null PR", withSource({ repoId: String(repositoryId), prId: null }), "QUEUED"],
  ["no PR, org or repo", withSource({ prId: undefined, org: "Deskohub", repo: "deskohub-site" }), "QUEUED"],
  ["no meta and a null custom environment", deployment({ meta: undefined, customEnvironment: null }), "QUEUED"],
  ["agreeing meta PR", deployment({ meta: { githubPrId: "45", githubCommitRef: ref } }), "QUEUED"],
  ["any metrics source", deployment({ source: "git" }), "QUEUED"],
]) {
  test(`accepts a created preview with ${name}`, async () => {
    const { input } = create();
    const { request } = reply(json(body));
    const result = await requestPreviewDeployment({ ...input, request });
    assert.deepEqual(result, { id: "dpl_New123", createdAt, state });
    assert.deepEqual(Object.keys(result), ["id", "createdAt", "state"]);
  });
}

test("the metadata read can observe readiness, but cannot follow a malformed receipt", async () => {
  let count = 0;
  const request = async (url, init) => {
    count++;
    assert.equal(String(url), "https://api.vercel.com/v13/deployments/dpl_New123?withGitRepoInfo=true&teamId=" + teamId);
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.headers.Authorization, "Bearer " + metadataToken);
    return Response.json(deployment({ readyState: "READY" }));
  };
  const created = { id: "dpl_New123", createdAt, state: "QUEUED" };
  const input = { desired: desiredFor(), metadataToken, request, created };
  for (const value of [
    null, undefined, {}, new Proxy({}, { ownKeys() { throw new Error("unreadable"); } }),
    { ...created, id: "dpl_New123/foreign" }, { ...created, id: ["dpl_New123"] },
    { ...created, state: "ERROR" }, { ...created, createdAt: 1 }, { ...created, createdAt: "12" },
    { ...created, get id() { throw new Error("do not read"); } }, { ...created, url: createUrl },
  ]) assert.equal(await confirmRequestedDeployment({ ...input, created: value }), false);
  assert.equal(count, 0);
  assert.equal(await confirmRequestedDeployment(input), true);
  assert.equal(count, 1);
  for (const request of [
    async () => Response.json(deployment({ id: "dpl_Other" })),
    async () => Response.json(deployment({ createdAt: createdAt - 1 })),
    async () => Response.json(deployment({ readyState: "ERROR" })),
    async () => { throw new Error("unavailable"); },
  ]) assert.equal(await confirmRequestedDeployment({ ...input, request }), false);
});
