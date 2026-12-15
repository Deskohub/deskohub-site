import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import * as buildAuthority from "./build-authority.mjs";

const { verifyBuildAuthority, verifyPreviewRun } = buildAuthority;

// A synthetic repository, run and lease store. Every value is a stub;
// nothing here reaches GitHub or a coordinator.
const githubToken = "stub-github-token";
const workflowId = "777";
const runId = "4242";
const workflowSha = "c".repeat(40);
const headSha = "a".repeat(40);
const api = "https://api.github.com/repos/Deskohub/deskohub-site";
const runUrl = `${api}/actions/runs/${runId}`;
const attemptUrl = `${runUrl}/attempts/1`;
const environmentUrl = `${api}/environments/workspace-backend-preview`;
const approvalsUrl = `${runUrl}/approvals`;

const desiredFor = ({ prNumber = 42, sha = headSha, headRef = `feat/pr-${prNumber}` } = {}) =>
  desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: prNumber,
    head_sha: sha,
    head_ref: headRef,
  });

const env = Object.freeze({
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "Deskohub/deskohub-site",
  GITHUB_REPOSITORY_ID: "1015951989",
  GITHUB_REPOSITORY_OWNER_ID: "361691508",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF:
    "Deskohub/deskohub-site/.github/workflows/workspace-preview-request.yml@refs/heads/main",
  GITHUB_WORKFLOW_SHA: workflowSha,
  GITHUB_SHA: workflowSha,
  GITHUB_RUN_ID: runId,
  GITHUB_RUN_ATTEMPT: "1",
  WORKSPACE_PREVIEW_MODE: "on-demand",
  PR_NUMBER: "42",
  HEAD_SHA: headSha,
});

const runFor = (overrides = {}) => ({
  id: Number(runId),
  run_attempt: 1,
  workflow_id: Number(workflowId),
  path: ".github/workflows/workspace-preview-request.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: workflowSha,
  repository: { id: 1015951989, owner: { id: 361691508 } },
  head_repository: { id: 1015951989, owner: { id: 361691508 } },
  status: "in_progress",
  conclusion: null,
  ...overrides,
});

const reviewer = { type: "User", id: 7 };
const approvalEnvironment = { id: 9, name: "workspace-backend-preview" };
const environmentBody = {
  ...approvalEnvironment,
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer }] }],
};
const approval = { state: "approved", user: reviewer, environments: [approvalEnvironment] };

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

/** A stub GitHub serving routes by URL; a route may be a function of the call count. */
const github = (overrides = {}) => {
  const routes = {
    [environmentUrl]: () => json(environmentBody),
    [approvalsUrl]: () => json([approval]),
    [attemptUrl]: () => json(runFor()),
    [runUrl]: () => json(runFor()),
    ...overrides,
  };
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route === undefined) return new Response("{}", { status: 404 });
    return route(calls.filter((call) => call.url === url).length);
  };
  return { calls, request };
};

const leaseFor = (desired = desiredFor(), overrides = {}) => ({
  repository: "Deskohub/deskohub-site",
  run_id: runId,
  run_attempt: "1",
  preview_branch: desired.branch.lease_branch,
  ...overrides,
});

const leaseStore = (lease) => {
  const reads = [];
  const readLease = async (branch) => {
    reads.push(branch);
    return typeof lease === "function" ? lease(branch) : lease;
  };
  return { reads, readLease };
};

const verify = ({ input = {}, routes, verifier = verifyBuildAuthority, ...options } = {}) => {
  const stub = github(routes);
  const store = leaseStore("lease" in options ? options.lease : leaseFor());
  const result = verifier({
    env,
    desired: desiredFor(),
    workflowId,
    githubToken,
    request: stub.request,
    readLease: store.readLease,
    ...input,
  });
  return { stub, store, result };
};

describe("verifyBuildAuthority", () => {
  test("returns the flattened claim, in build-record shape, for an approved active leased run", async () => {
    const desired = desiredFor();
    const { stub, store, result } = verify();
    const claim = await result;
    assert.deepEqual(claim, {
      repository_id: "1015951989",
      environment_id: desired.environment_id,
      pr_number: "42",
      workflow_id: workflowId,
      run_id: runId,
      run_attempt: "1",
      workflow_sha: workflowSha,
      head_sha: headSha,
    });
    assert.deepEqual(Object.keys(claim), [
      "repository_id",
      "environment_id",
      "pr_number",
      "workflow_id",
      "run_id",
      "run_attempt",
      "workflow_sha",
      "head_sha",
    ]);
    for (const value of Object.values(claim)) assert.equal(typeof value, "string");
    assert.deepEqual(store.reads, ["feat/pr-42"]);
    // Approval, then the attempt before and after the lease read.
    assert.deepEqual(
      new Set(stub.calls.slice(0, 2).map(({ url }) => url)),
      new Set([environmentUrl, approvalsUrl])
    );
    assert.deepEqual(stub.calls.slice(2).map(({ url }) => url), [attemptUrl, runUrl, attemptUrl, runUrl]);
    for (const { init } of stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
    }
  });

  test("requires injected request and lease readers, with no live default", async () => {
    for (const input of [{ request: undefined }, { readLease: undefined }, { request: "fetch" }]) {
      const { stub, store, result } = verify({ input });
      assert.equal(await result, undefined);
      assert.equal(stub.calls.length, 0);
      assert.equal(store.reads.length, 0);
    }
    assert.equal(await verifyBuildAuthority(), undefined);
  });

  test("refuses a missing or foreign trusted context before any read", async () => {
    const contexts = [
      {},
      { GITHUB_EVENT_NAME: "pull_request_target" },
      { GITHUB_REPOSITORY: "Fork/deskohub-site" },
      { GITHUB_REPOSITORY: "deskohub/deskohub-site" },
      { GITHUB_REPOSITORY_ID: "1" },
      { GITHUB_REPOSITORY_OWNER_ID: "1" },
      { GITHUB_REF: "refs/heads/feat/pr-42" },
      { GITHUB_REF_PROTECTED: "false" },
      {
        GITHUB_WORKFLOW_REF:
          "Deskohub/deskohub-site/.github/workflows/workspace-backend-preview.yml@refs/heads/main",
      },
      { GITHUB_SHA: "d".repeat(40) },
      { WORKSPACE_PREVIEW_MODE: "off" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_RUN_ATTEMPT: undefined },
      { GITHUB_RUN_ID: undefined },
      { GITHUB_RUN_ID: "0" },
      { GITHUB_RUN_ID: "42/../1" },
      { PR_NUMBER: "43" },
      { PR_NUMBER: undefined },
      { HEAD_SHA: "b".repeat(40) },
      { HEAD_SHA: undefined },
    ];
    for (const change of contexts) {
      const input = {
        env: Object.keys(change).length === 0 ? {} : { ...env, ...change },
      };
      const { stub, store, result } = verify({ input });
      assert.equal(await result, undefined, JSON.stringify(change));
      assert.equal(stub.calls.length, 0, JSON.stringify(change));
      assert.equal(store.reads.length, 0, JSON.stringify(change));
    }
  });

  test("refuses a non-canonical, foreign or stale desired environment and bad inputs", async () => {
    const tampered = desiredFor();
    tampered.branch = { ...tampered.branch, lease_branch: "other" };
    for (const input of [
      { desired: undefined },
      { desired: tampered },
      { desired: desiredFor({ prNumber: 43 }) },
      { desired: desiredFor({ sha: "b".repeat(40) }) },
      { workflowId: 777 },
      { workflowId: "0" },
      { workflowId: undefined },
      { githubToken: undefined },
      { githubToken: "bad token" },
    ]) {
      const { stub, result } = verify({ input });
      assert.equal(await result, undefined);
      assert.equal(stub.calls.length, 0);
    }
  });

  test("requires a recorded approval by a configured human reviewer", async () => {
    const bot = { type: "Bot", id: 7 };
    for (const routes of [
      { [approvalsUrl]: () => json([]) },
      { [approvalsUrl]: () => json([{ ...approval, state: "rejected" }]) },
      { [approvalsUrl]: () => json([{ ...approval, user: { type: "User", id: 8 } }]) },
      { [approvalsUrl]: () => json([{ ...approval, user: bot }]) },
      { [approvalsUrl]: () => json([{ ...approval, environments: [{ id: 10, name: "workspace-backend-preview" }] }]) },
      { [environmentUrl]: () => json({ ...environmentBody, protection_rules: [] }) },
      {
        [environmentUrl]: () =>
          json({
            ...environmentBody,
            protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "Team", reviewer: { id: 7 } }] }],
          }),
      },
      { [approvalsUrl]: () => new Response("{}", { status: 404 }) },
    ]) {
      const { store, result } = verify({ routes });
      assert.equal(await result, undefined);
      assert.equal(store.reads.length, 0);
    }
  });

  test("requires the exact attempt active on the trusted controller", async () => {
    for (const run of [
      runFor({ status: "completed", conclusion: "success" }),
      runFor({ run_attempt: 2 }),
      runFor({ workflow_id: 778 }),
      runFor({ head_sha: "d".repeat(40) }),
      runFor({ path: ".github/workflows/workspace-backend-preview.yml" }),
      runFor({ event: "push" }),
      runFor({ head_branch: "feat/pr-42" }),
      runFor({ repository: { id: 1, owner: { id: 361691508 } } }),
    ]) {
      const { store, result } = verify({ routes: { [attemptUrl]: () => json(run), [runUrl]: () => json(run) } });
      assert.equal(await result, undefined);
      assert.equal(store.reads.length, 0);
    }
    // A rerun shows on the run itself.
    const { result } = verify({ routes: { [runUrl]: () => json(runFor({ run_attempt: 2 })) } });
    assert.equal(await result, undefined);
  });

  test("refuses a run that stops or is rerun while the lease is read", async () => {
    for (const late of [
      runFor({ status: "completed", conclusion: "cancelled" }),
      runFor({ run_attempt: 2 }),
    ]) {
      const { store, result } = verify({
        routes: { [runUrl]: (count) => json(count === 1 ? runFor() : late) },
      });
      assert.equal(await result, undefined);
      assert.equal(store.reads.length, 1);
    }
  });

  test("requires a fresh lease naming exactly this run and branch", async () => {
    const desired = desiredFor();
    for (const lease of [
      undefined,
      null,
      "Deskohub/deskohub-site",
      leaseFor(desired, { repository: "Fork/deskohub-site" }),
      leaseFor(desired, { repository: "deskohub/deskohub-site" }),
      leaseFor(desired, { run_id: "4241" }),
      leaseFor(desired, { run_id: 4242 }),
      leaseFor(desired, { run_attempt: "2" }),
      leaseFor(desired, { run_attempt: 1 }),
      leaseFor(desired, { preview_branch: "feat/pr-43" }),
      leaseFor(desired, { extra: "x" }),
      (() => {
        const { preview_branch: _, ...rest } = leaseFor(desired);
        return rest;
      })(),
    ]) {
      const { store, result } = verify({ lease });
      assert.equal(await result, undefined, JSON.stringify(lease));
      assert.deepEqual(store.reads, ["feat/pr-42"]);
    }
    const { result } = verify({
      lease: () => {
        throw new Error("coordinator unavailable");
      },
    });
    assert.equal(await result, undefined);
    const rejected = verify({ lease: () => Promise.reject(new Error("timeout")) });
    assert.equal(await rejected.result, undefined);
  });

  test("refuses redirected, failed, oversized or non-Response GitHub answers", async () => {
    const redirected = () => {
      const response = json(runFor());
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
    for (const routes of [
      { [attemptUrl]: redirected },
      { [environmentUrl]: () => {
        const response = json(environmentBody);
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      } },
      { [approvalsUrl]: () => new Response(null, { status: 302, headers: { location: "https://example.test" } }) },
      { [approvalsUrl]: () => json([approval], { status: 201 }) },
      { [approvalsUrl]: () => json([approval], { headers: { "content-length": String(2 * 1024 * 1024) } }) },
      { [environmentUrl]: () => ({ ok: true, status: 200, json: async () => environmentBody }) },
      { [runUrl]: () => {
        throw new TypeError("network");
      } },
    ]) {
      const { result } = verify({ routes });
      assert.equal(await result, undefined);
    }
  });
});

const claimFor = (desired = desiredFor()) => ({
  repository_id: "1015951989",
  environment_id: desired.environment_id,
  pr_number: "42",
  workflow_id: workflowId,
  run_id: runId,
  run_attempt: "1",
  workflow_sha: workflowSha,
  head_sha: headSha,
});

const missingApproval = [
  { [approvalsUrl]: () => json([]) },
  { [approvalsUrl]: () => new Response("{}", { status: 404 }) },
  { [environmentUrl]: () => new Response("{}", { status: 404 }) },
  { [approvalsUrl]: () => json([{ ...approval, user: { type: "Bot", id: 7 } }]) },
];

describe("verifyPreviewRun", () => {
  test("returns the same claim as verifyBuildAuthority from run reads alone", async () => {
    const preview = verify({ verifier: verifyPreviewRun });
    const authority = verify();
    const claim = await preview.result;
    assert.deepEqual(claim, claimFor());
    assert.deepEqual(Object.keys(claim), Object.keys(claimFor()));
    assert.deepEqual(claim, await authority.result);
    assert.deepEqual(preview.store.reads, ["feat/pr-42"]);
    // The attempt before and after the lease read; no environment or approval read.
    assert.deepEqual(preview.stub.calls.map(({ url }) => url), [attemptUrl, runUrl, attemptUrl, runUrl]);
    for (const { init } of preview.stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
    }
  });

  test("needs no environment approval, while verifyBuildAuthority still refuses without one", async () => {
    for (const routes of missingApproval) {
      const preview = verify({ verifier: verifyPreviewRun, routes });
      assert.deepEqual(await preview.result, claimFor());
      assert.equal(preview.stub.calls.filter(({ url }) => url === approvalsUrl || url === environmentUrl).length, 0);
      const authority = verify({ routes });
      assert.equal(await authority.result, undefined);
      assert.equal(authority.store.reads.length, 0);
    }
  });

  test("ignores a caller's checkReview and never calls it", async () => {
    let called = false;
    const checkReview = () => {
      called = true;
      return false;
    };
    const { result } = verify({ verifier: verifyPreviewRun, input: { checkReview } });
    assert.deepEqual(await result, claimFor());
    assert.equal(called, false);
  });

  test("refuses every run, context, input and lease doubt verifyBuildAuthority refuses", async () => {
    const tampered = desiredFor();
    tampered.branch = { ...tampered.branch, lease_branch: "other" };
    const desired = desiredFor();
    const late = (run) => ({ [runUrl]: (count) => json(count === 1 ? runFor() : run) });
    const redirected = () => {
      const response = json(runFor());
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
    const cases = [
      { input: { request: undefined } },
      { input: { readLease: undefined } },
      { input: { env: {} } },
      { input: { env: { ...env, GITHUB_EVENT_NAME: "pull_request_target" } } },
      { input: { env: { ...env, GITHUB_REF: "refs/heads/feat/pr-42" } } },
      { input: { env: { ...env, GITHUB_REF_PROTECTED: "false" } } },
      { input: { env: { ...env, GITHUB_RUN_ATTEMPT: "2" } } },
      { input: { env: { ...env, GITHUB_RUN_ID: "42/../1" } } },
      { input: { env: { ...env, PR_NUMBER: "43" } } },
      { input: { env: { ...env, HEAD_SHA: "b".repeat(40) } } },
      { input: { desired: tampered } },
      { input: { desired: desiredFor({ prNumber: 43 }) } },
      { input: { workflowId: "0" } },
      { input: { githubToken: "bad token" } },
      { routes: { [attemptUrl]: () => json(runFor({ status: "completed", conclusion: "success" })) } },
      { routes: { [runUrl]: () => json(runFor({ run_attempt: 2 })) } },
      { routes: { [attemptUrl]: () => json(runFor({ workflow_id: 778 })) } },
      { routes: { [attemptUrl]: () => json(runFor({ head_branch: "feat/pr-42" })) } },
      { routes: late(runFor({ status: "completed", conclusion: "cancelled" })) },
      { routes: late(runFor({ run_attempt: 2 })) },
      { routes: { [attemptUrl]: redirected } },
      { routes: { [runUrl]: () => json(runFor(), { status: 201 }) } },
      { lease: undefined },
      { lease: leaseFor(desired, { run_id: "4241" }) },
      { lease: leaseFor(desired, { run_attempt: "2" }) },
      { lease: leaseFor(desired, { preview_branch: "feat/pr-43" }) },
      { lease: leaseFor(desired, { extra: "x" }) },
      { lease: () => Promise.reject(new Error("timeout")) },
    ];
    for (const change of cases) {
      const label = JSON.stringify(change, (_, value) => (typeof value === "function" ? "fn" : value));
      for (const verifier of [verifyPreviewRun, verifyBuildAuthority]) {
        const { result } = verify({ ...change, verifier });
        assert.equal(await result, undefined, `${verifier.name} ${label}`);
      }
    }
    assert.equal(await verifyPreviewRun(), undefined);
  });
});

describe("no approval bypass", () => {
  test("verifyBuildAuthority ignores any caller flag and always reads the human approval", async () => {
    const flags = {
      skipReview: true,
      skipApproval: true,
      requireApproval: false,
      approved: true,
      preview: true,
      checkReview: () => true,
    };
    for (const routes of missingApproval) {
      const { stub, store, result } = verify({ routes, input: flags });
      assert.equal(await result, undefined);
      assert.equal(store.reads.length, 0);
      assert.ok(stub.calls.some(({ url }) => url === approvalsUrl || url === environmentUrl));
    }
    const { stub, result } = verify({ input: flags });
    assert.deepEqual(await result, claimFor());
    assert.ok(stub.calls.some(({ url }) => url === approvalsUrl));
    assert.ok(stub.calls.some(({ url }) => url === environmentUrl));
  });

  test("a checkReview can only refuse more", async () => {
    for (const checkReview of [() => false, () => "true", () => 1, () => {
      throw new Error("review unavailable");
    }]) {
      const { store, result } = verify({ input: { checkReview } });
      assert.equal(await result, undefined);
      assert.equal(store.reads.length, 0);
    }
  });

  test("the module exports only the two verifiers", () => {
    assert.deepEqual(Object.keys(buildAuthority).sort(), ["verifyBuildAuthority", "verifyPreviewRun"]);
  });
});
