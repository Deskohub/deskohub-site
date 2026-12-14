import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { observeBuildAttempt } from "./build-attempt.mjs";

// A synthetic repository. Every value is a stub; nothing here reaches GitHub.
const githubToken = "stub-github-token";
const runsApi = "https://api.github.com/repos/Deskohub/deskohub-site/actions/runs";
const runUrl = `${runsApi}/4242`;
const attemptUrl = `${runUrl}/attempts/2`;

const claim = Object.freeze({
  run_id: "4242",
  run_attempt: "2",
  workflow_id: "777",
  workflow_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  environment_id: "wp-0a1b2c-81",
  pr_number: "81",
  repository_id: "1015951989",
});

const runFor = (overrides = {}) => ({
  id: 4242,
  run_attempt: 2,
  workflow_id: 777,
  path: ".github/workflows/workspace-preview-request.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: "a".repeat(40),
  repository: { id: 1015951989, owner: { id: 361691508 } },
  head_repository: { id: 1015951989, owner: { id: 361691508 } },
  status: "completed",
  conclusion: "success",
  ...overrides,
});

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

/** A stub GitHub that serves the given responses by URL and records each call. */
const github = (routes) => {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route === undefined) return new Response("{}", { status: 404 });
    return typeof route === "function" ? route(calls.length) : route();
  };
  return { calls, request };
};

const observe = (attempt, current, input = {}) => {
  const stub = github({ [attemptUrl]: attempt, [runUrl]: current });
  return { stub, result: observeBuildAttempt({ claim, githubToken, request: stub.request, ...input }) };
};

const both = (run) => observe(() => json(run), () => json(run));

describe("observeBuildAttempt", () => {
  test("reports completed for a consistent terminal attempt, reading the attempt first", async () => {
    const { stub, result } = both(runFor());
    assert.equal(await result, "completed");
    assert.deepEqual(stub.calls.map(({ url }) => url), [attemptUrl, runUrl]);
    for (const { init } of stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
    }
  });

  test("reports completed for every documented terminal conclusion", async () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "startup_failure"]) {
      assert.equal(await both(runFor({ conclusion })).result, "completed", conclusion);
    }
  });

  test("reports active for a queued or running attempt", async () => {
    for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
      assert.equal(await both(runFor({ status, conclusion: null })).result, "active", status);
    }
  });

  test("accepts the workflow path pinned to main", async () => {
    for (const path of [
      ".github/workflows/workspace-preview-request.yml@main",
      ".github/workflows/workspace-preview-request.yml@refs/heads/main",
    ]) {
      assert.equal(await both(runFor({ path })).result, "completed", path);
    }
  });

  test("is unknown when a rerun replaced the claimed attempt", async () => {
    for (const current of [
      runFor({ run_attempt: 3, status: "in_progress", conclusion: null }),
      runFor({ run_attempt: 3 }),
    ]) {
      assert.equal(await observe(() => json(runFor()), () => json(current)).result, "unknown");
    }
  });

  test("is unknown when the run is behind or the attempt endpoint serves another attempt", async () => {
    assert.equal(await observe(() => json(runFor()), () => json(runFor({ run_attempt: 1 }))).result, "unknown");
    assert.equal(await observe(() => json(runFor({ run_attempt: 3 })), () => json(runFor())).result, "unknown");
    assert.equal(await observe(() => json(runFor({ run_attempt: "2" })), () => json(runFor())).result, "unknown");
  });

  test("is unknown when the attempt finished between the two reads", async () => {
    const running = runFor({ status: "in_progress", conclusion: null });
    assert.equal(await observe(() => json(running), () => json(runFor())).result, "unknown");
    assert.equal(await observe(() => json(runFor()), () => json(running)).result, "unknown");
    assert.equal(
      await observe(() => json(runFor()), () => json(runFor({ conclusion: "failure" }))).result,
      "unknown"
    );
  });

  test("is unknown for a foreign run, workflow, repository, event, branch or SHA", async () => {
    const foreign = {
      id: 4243,
      workflow_id: 778,
      path: ".github/workflows/workspace-e2e.yml",
      event: "pull_request",
      head_branch: "feat/pr-81",
      head_sha: "b".repeat(40),
      repository: { id: 1, owner: { id: 361691508 } },
      head_repository: { id: 1015951989, owner: { id: 1 } },
    };
    for (const [field, value] of Object.entries(foreign)) {
      const run = runFor({ [field]: value });
      assert.equal(await both(run).result, "unknown", field);
    }
    for (const path of [
      ".github/workflows/workspace-preview-request.yml@feat/pr-81",
      "evil/.github/workflows/workspace-preview-request.yml",
      ".github/workflows/workspace-preview-request.yaml",
    ]) {
      assert.equal(await both(runFor({ path })).result, "unknown", path);
    }
    assert.equal(await both(runFor({ head_repository: undefined })).result, "unknown");
  });

  test("is unknown for an unverified status or conclusion", async () => {
    for (const fields of [
      { status: "completed", conclusion: null },
      { status: "completed", conclusion: "mystery" },
      { status: "in_progress", conclusion: "success" },
      { status: "paused", conclusion: null },
      { status: undefined, conclusion: undefined },
    ]) {
      assert.equal(await both(runFor(fields)).result, "unknown", JSON.stringify(fields));
    }
  });

  test("never reads a failed or missing read as idle", async () => {
    for (const response of [
      () => new Response("{}", { status: 404 }),
      () => new Response("{}", { status: 403 }),
      () => new Response("{}", { status: 500 }),
      () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }),
      () => {
        throw new TypeError("network down");
      },
      () => new Response("not json", { status: 200 }),
      () => new Response("[]", { status: 200 }),
      () => json(runFor(), { headers: { "content-length": String(2 * 1024 * 1024) } }),
      () => new Response("x".repeat(1024 * 1024 + 1), { status: 200 }),
      () => ({ status: 200, json: async () => runFor() }),
    ]) {
      assert.equal(await observe(response, () => json(runFor())).result, "unknown");
      assert.equal(await observe(() => json(runFor()), response).result, "unknown");
    }
  });

  test("refuses a followed redirect", async () => {
    const redirected = () => {
      const response = json(runFor());
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
    assert.equal(await observe(redirected, () => json(runFor())).result, "unknown");
  });

  test("is unknown without a request for a malformed claim or token", async () => {
    const malformed = [
      undefined,
      {},
      { ...claim, run_id: "0" },
      { ...claim, run_id: 4242 },
      { ...claim, run_attempt: "02" },
      { ...claim, run_attempt: "../1" },
      { ...claim, workflow_id: "-1" },
      { ...claim, workflow_sha: "A".repeat(40) },
      { ...claim, head_sha: "c".repeat(39) },
      { ...claim, environment_id: "wp-zz-81" },
      { ...claim, pr_number: "81a" },
      { ...claim, repository_id: "1" },
    ];
    for (const bad of malformed) {
      const stub = github({});
      assert.equal(await observeBuildAttempt({ claim: bad, githubToken, request: stub.request }), "unknown");
      assert.equal(stub.calls.length, 0);
    }
    for (const token of [undefined, "", "bad token", "x\nAuthorization: y"]) {
      const stub = github({});
      assert.equal(await observeBuildAttempt({ claim, githubToken: token, request: stub.request }), "unknown");
      assert.equal(stub.calls.length, 0);
    }
  });

  test("leaks neither the token nor response values", async () => {
    const secret = "ghs_stubSecretValue123";
    const logged = [];
    const original = { log: console.log, error: console.error, warn: console.warn };
    for (const name of Object.keys(original)) console[name] = (...args) => logged.push(args);
    try {
      const results = [];
      for (const response of [
        () => {
          throw new Error(`boom ${secret}`);
        },
        () => new Response(`{"message":"${secret}"}`, { status: 401 }),
        () => json(runFor({ conclusion: secret })),
      ]) {
        const stub = github({ [attemptUrl]: response, [runUrl]: response });
        results.push(await observeBuildAttempt({ claim, githubToken: secret, request: stub.request }));
        for (const { url } of stub.calls) assert.ok(!url.includes(secret));
      }
      assert.deepEqual(results, ["unknown", "unknown", "unknown"]);
    } finally {
      Object.assign(console, original);
    }
    assert.ok(!JSON.stringify(logged).includes(secret));
  });
});
