import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { projectId, repositoryId, teamId } from "./target.mjs";
import { observeBranchDeployments } from "./vercel-branch-deployments.mjs";

const accessToken = "stub-vercel-token";

/** One synthetic PR: its desired environment and a deployment factory. */
const pr = (number, ref = `feat/pr-${number}`) => ({
  number,
  ref,
  desired: desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: number,
    head_sha: "b".repeat(40),
    head_ref: ref,
  }),
  deployment: (suffix, extra = {}) => ({
    uid: `dpl_pr${number}${suffix}`,
    name: "deskohub-workspace-site",
    url: `workspace-pr${number}${suffix}.vercel.app`,
    projectId,
    target: null,
    state: "READY",
    meta: { githubCommitRef: ref, githubRepoId: String(repositoryId), githubPrId: String(number) },
    ...extra,
  }),
});

const page = (deployments, pagination = { count: deployments.length, next: null, prev: null }) =>
  Response.json({ deployments, pagination });

/**
 * A synthetic Vercel listing keyed by exact branch, shared by concurrent PRs.
 * `respond(url)` overrides the response.
 */
function transport(byBranch = {}, respond) {
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (respond) return respond(url);
    return page(byBranch[url.searchParams.get("branch")] ?? []);
  };
  return { request, calls };
}

const observe = (subject, options) =>
  observeBranchDeployments({ desired: subject.desired, accessToken, ...options });

test("reads only the fixed project and team listing for the exact branch, in every state", async () => {
  const subject = pr(45);
  const { request, calls } = transport();
  assert.equal(await observe(subject, { request }), "absent");
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(`${url.origin}${url.pathname}`, "https://api.vercel.com/v7/deployments");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    projectId,
    teamId,
    branch: subject.ref,
    limit: "100",
  });
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
  assert.ok(init.signal instanceof AbortSignal);
});

test("concurrent PRs see only their own branch", async () => {
  const closing = pr(45);
  const sibling = pr(46, "feat/pr-45-2");
  const { request } = transport({ [sibling.ref]: [sibling.deployment("a")] });
  const [closed, open] = await Promise.all([
    observe(closing, { request }),
    observe(sibling, { request }),
  ]);
  assert.equal(closed, "absent");
  assert.equal(open, "present");
});

test("any remaining same-ref preview blocks, whatever its state or head", async () => {
  const subject = pr(45);
  for (const state of ["READY", "ERROR", "CANCELED", "BUILDING", "QUEUED", "INITIALIZING"]) {
    const { request } = transport({ [subject.ref]: [subject.deployment("a", { state })] });
    assert.equal(await observe(subject, { request }), "present", state);
  }
  // A deployment from another PR that reused the ref still blocks.
  const reused = subject.deployment("b", { meta: { ...subject.deployment("b").meta, githubPrId: "99" } });
  assert.equal(await observe(subject, { request: transport({ [subject.ref]: [reused] }).request }), "present");
});

test("a nonempty page blocks without reading further pages", async () => {
  const subject = pr(45);
  const { request, calls } = transport({}, () =>
    page([subject.deployment("a")], { count: 1, next: 1_700_000_000_000, prev: null }),
  );
  assert.equal(await observe(subject, { request }), "present");
  assert.equal(calls.length, 1);
});

test("an empty page is absence only at the confirmed end of the listing", async () => {
  const subject = pr(45);
  const cases = [
    { count: 0, next: null, prev: 1_700_000_000_000 },
    { count: 0, next: null },
    { count: 0, next: 1_700_000_000_000, prev: null },
    { count: 1, next: null, prev: null },
    { next: null, prev: null },
    { count: 0, prev: null },
  ];
  for (const pagination of cases) {
    const { request } = transport({}, () => page([], pagination));
    assert.equal(await observe(subject, { request }), "unknown", JSON.stringify(pagination));
  }
  assert.equal(
    await observe(subject, { request: transport({}, () => Response.json({ deployments: [] })).request }),
    "unknown",
  );
});

test("never infers absence from an error or a refused response", async () => {
  const subject = pr(45);
  const responses = [
    () => new Response(null, { status: 404 }),
    () => Response.json({ error: { code: "not_found" } }, { status: 404 }),
    () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 500 }),
    () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
    () => new Response("not json", { status: 200 }),
    () => Response.json([]),
    () => Response.json({ error: {}, deployments: [], pagination: { count: 0, next: null, prev: null } }),
    () => Response.json({ deployments: {}, pagination: { count: 0, next: null } }),
    () => ({ status: 200, json: async () => ({ deployments: [], pagination: { count: 0, next: null } }) }),
    () => {
      throw new Error("network down");
    },
  ];
  for (const respond of responses) {
    assert.equal(await observe(subject, { request: transport({}, respond).request }), "unknown");
  }
});

test("refuses a redirected response", async () => {
  const subject = pr(45);
  const redirected = page([]);
  Object.defineProperty(redirected, "redirected", { value: true });
  assert.equal(await observe(subject, { request: transport({}, () => redirected).request }), "unknown");
});

test("refuses an oversized body, declared or streamed", async () => {
  const subject = pr(45);
  const huge = "x".repeat(2 * 1024 * 1024 + 1);
  const declared = () =>
    new Response("{}", { headers: { "content-length": String(huge.length) } });
  const streamed = () =>
    new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(huge));
        controller.close();
      },
    }));
  for (const respond of [declared, streamed]) {
    assert.equal(await observe(subject, { request: transport({}, respond).request }), "unknown");
  }
});

test("conflicting or malformed entries are unknown, not absence or presence", async () => {
  const subject = pr(45);
  const other = pr(46, "feat/pr-45-2");
  const own = subject.deployment("a");
  const entries = [
    // The filter returned another branch.
    [own, other.deployment("a")],
    [other.deployment("a")],
    // Another project, repository or a non-preview target.
    [{ ...own, projectId: "prj_other" }],
    [{ ...own, projectId: undefined }],
    [{ ...own, meta: { ...own.meta, githubRepoId: "1" } }],
    [{ ...own, target: "production" }],
    [{ ...own, target: undefined }],
    // Malformed or repeated entries.
    [{ ...own, uid: "not-a-deployment" }],
    [{ ...own, meta: undefined }],
    [{ ...own, meta: { ...own.meta, githubCommitRef: undefined } }],
    [null],
    [own, own],
  ];
  for (const deployments of entries) {
    const { request } = transport({}, () => page(deployments));
    assert.equal(await observe(subject, { request }), "unknown", JSON.stringify(deployments));
  }
  const tooMany = Array.from({ length: 101 }, (_, index) => subject.deployment(`n${index}`));
  assert.equal(await observe(subject, { request: transport({}, () => page(tooMany)).request }), "unknown");
});

test("untrusted input is unknown without any request", async () => {
  const subject = pr(45);
  const { request, calls } = transport();
  const tampered = structuredClone(subject.desired);
  tampered.branch.vercel_git_branch = "feat/pr-46";
  const inputs = [
    { desired: tampered, accessToken, request },
    { desired: undefined, accessToken, request },
    { desired: subject.desired, accessToken: "", request },
    { desired: subject.desired, accessToken: "bad token\n", request },
    { desired: subject.desired, accessToken: undefined, request },
    { desired: subject.desired, accessToken, request: undefined },
  ];
  for (const input of inputs) assert.equal(await observeBranchDeployments(input), "unknown");
  assert.equal(await observeBranchDeployments(), "unknown");
  assert.equal(calls.length, 0);
});
