import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { verifyActivePreviewRun } from "./active-preview-run.mjs";
import {
  activeRunFixture,
  coverageTarget,
  dispatchInputs,
  githubToken,
  workflowSha,
} from "./active-preview-run.test-utils.mjs";

const consoleMethods = ["log", "info", "warn", "error", "debug", "trace"];
let logged;
let saved;
let realFetch;
beforeEach(() => {
  logged = [];
  saved = consoleMethods.map((name) => console[name]);
  for (const name of consoleMethods) console[name] = (...args) => logged.push(args);
  realFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail("No live network");
});
afterEach(() => {
  consoleMethods.forEach((name, index) => { console[name] = saved[index]; });
  globalThis.fetch = realFetch;
  assert.deepEqual(logged, []);
});

const paths = (fixture) => fixture.calls.map(({ url }) => url.replace(/^.*?deskohub-site\//, ""));
const expectedPaths = (runId, attempt) => [
  "actions/workflows/workspace-e2e.yml",
  "branches/main",
  `actions/runs/${runId}/attempts/${attempt}`,
  `actions/runs/${runId}`,
  "actions/workflows/workspace-e2e.yml",
  "branches/main",
];

/** Asserts `false` with no request at all for one changed input. */
async function refusedOffline(change, options) {
  const fixture = activeRunFixture(options);
  const input = change(fixture.input, fixture) ?? fixture.input;
  assert.equal(await verifyActivePreviewRun(input), false);
  assert.deepEqual(fixture.calls, []);
}

/** Asserts `false` after a changed reply. */
async function refusedRead(change, options) {
  const fixture = activeRunFixture(options);
  change(fixture);
  assert.equal(await verifyActivePreviewRun(fixture.input), false);
  return fixture;
}

test("a later active attempt of the dispatched run is verified with read-only GETs", async () => {
  const fixture = activeRunFixture();
  assert.equal(await verifyActivePreviewRun(fixture.input), true);
  assert.deepEqual(paths(fixture), expectedPaths(4242, 2));
  for (const { init } of fixture.calls) {
    assert.deepEqual(Object.keys(init).sort(), ["headers", "method", "redirect", "signal"]);
    assert.equal(init.headers.Authorization, "Bearer " + githubToken);
  }
});

test("the first attempt is verified and queued or waiting runs count as active", async () => {
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    const fixture = activeRunFixture({ attempt: 1, runId: 77 });
    fixture.run.status = status;
    fixture.pinned.status = status;
    assert.equal(await verifyActivePreviewRun(fixture.input), true, status);
    assert.deepEqual(paths(fixture), expectedPaths(77, 1));
  }
});

test("sibling environments on the same commits verify only their own run", async () => {
  const sibling = coverageTarget("52");
  sibling.head_sha = coverageTarget().head_sha;
  const own = activeRunFixture({ target: sibling });
  assert.equal(await verifyActivePreviewRun(own.input), true);

  // The sibling's run, named for PR 52, never verifies PR 51's selection.
  const other = activeRunFixture();
  other.run.display_title = own.run.display_title;
  other.pinned.display_title = own.run.display_title;
  assert.equal(await verifyActivePreviewRun(other.input), false);

  // Nor do PR 52's dispatch inputs verify against PR 51's selection.
  const mixed = activeRunFixture();
  mixed.input.inputs = structuredClone(own.input.inputs);
  assert.equal(await verifyActivePreviewRun(mixed.input), false);
  assert.deepEqual(mixed.calls, []);
});

test("the result is a boolean, never a throw, for any input shape", async () => {
  for (const value of [undefined, null, 1, "x", [], () => {}, new Proxy({}, {})]) {
    assert.equal(await verifyActivePreviewRun(value), false);
  }
});

test("only the exact top-level plain own data fields are accepted", async () => {
  await refusedOffline((input) => ({ ...input, dispatchToken: "synthetic-github-dispatch" }));
  await refusedOffline((input) => ({ ...input, authorize: async () => true }));
  await refusedOffline((input) => { const copy = { ...input }; delete copy.request; return copy; });
  await refusedOffline((input) => Object.assign(Object.create({ marker: 1 }), input));
  await refusedOffline((input) => Object.assign(Object.create(null), input));
  await refusedOffline((input) => new Proxy(input, {}));
  await refusedOffline((input) => {
    const copy = { ...input };
    Object.defineProperty(copy, "runId", { get: () => assert.fail("getter ran"), enumerable: true });
    return copy;
  });
  await refusedOffline((input) => {
    const copy = { ...input };
    Object.defineProperty(copy, "attempt", { value: input.attempt, enumerable: false });
    return copy;
  });
  await refusedOffline((input) => ({ ...input, [Symbol("extra")]: 1 }));
});

test("the input is snapshotted once and later drift does not change the answer", async () => {
  const fixture = activeRunFixture();
  const { input } = fixture;
  fixture.hooks.read = () => {
    input.env.GITHUB_RUN_ATTEMPT = "9";
    input.inputs.flows = "all";
    input.target.head_sha = "f".repeat(40);
    input.runId = "1";
    input.githubToken = "synthetic-other";
  };
  assert.equal(await verifyActivePreviewRun(input), true);
  assert.equal(fixture.calls.length, 6);
});

test("no live fetch or process environment is ever used as a fallback", async () => {
  await refusedOffline((input) => { input.request = undefined; });
  await refusedOffline((input) => { input.env = process.env; });
  const fixture = activeRunFixture();
  const previous = process.env.GITHUB_RUN_ID;
  process.env.GITHUB_RUN_ID = "1";
  try {
    assert.equal(await verifyActivePreviewRun(fixture.input), true);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = previous;
  }
});

test("the env must be the protected workspace-e2e dispatch context of this attempt", async () => {
  const cases = {
    "mode off": { WORKSPACE_PREVIEW_MODE: "off" },
    "mode missing": { WORKSPACE_PREVIEW_MODE: undefined },
    "repository case": { GITHUB_REPOSITORY: "deskohub/deskohub-site" },
    "repository id": { GITHUB_REPOSITORY_ID: "1" },
    "owner id": { GITHUB_REPOSITORY_OWNER_ID: "2" },
    "event": { GITHUB_EVENT_NAME: "push" },
    "ref": { GITHUB_REF: "refs/heads/feature/preview" },
    "unprotected": { GITHUB_REF_PROTECTED: "false" },
    "request workflow": {
      GITHUB_WORKFLOW_REF: "Deskohub/deskohub-site/.github/workflows/workspace-preview-request.yml@refs/heads/main",
    },
    "workflow on a branch": {
      GITHUB_WORKFLOW_REF: "Deskohub/deskohub-site/.github/workflows/workspace-e2e.yml@refs/heads/feature/preview",
    },
    "workflow sha": { GITHUB_WORKFLOW_SHA: "a".repeat(40) },
    "sha": { GITHUB_SHA: "a".repeat(40) },
    "run id": { GITHUB_RUN_ID: "4243" },
    "attempt": { GITHUB_RUN_ATTEMPT: "1" },
    "numeric attempt": { GITHUB_RUN_ATTEMPT: 2 },
  };
  for (const change of Object.values(cases)) {
    await refusedOffline((input) => {
      for (const [field, value] of Object.entries(change)) {
        if (value === undefined) delete input.env[field];
        else input.env[field] = value;
      }
    });
  }
  await refusedOffline((input) => {
    Object.defineProperty(input.env, "GITHUB_SHA", { get: () => workflowSha, enumerable: true });
  });
  await refusedOffline((input) => { input.env = Object.assign(Object.create({ GITHUB_SHA: workflowSha }), input.env); });
  await refusedOffline((input) => { input.env = new Proxy(input.env, {}); });
  await refusedOffline((input) => { const { GITHUB_SHA: _, ...rest } = input.env; input.env = Object.setPrototypeOf(rest, { GITHUB_SHA: workflowSha }); });
});

test("the run ID and attempt must be canonical GitHub ID strings", async () => {
  for (const [runId, attempt] of [["0", "2"], ["04242", "2"], ["4242", "02"], ["4242", "0"], ["4242", 2], [4242, "2"], ["4242", "x"], ["99999999999999999", "2"]]) {
    await refusedOffline((input) => {
      input.runId = runId;
      input.attempt = attempt;
      input.env.GITHUB_RUN_ID = String(runId);
      input.env.GITHUB_RUN_ATTEMPT = String(attempt);
    });
  }
});

test("dispatch inputs must equal exactly what the sender produced for this selection", async () => {
  const mismatches = {
    sha: { sha: "a".repeat(40) },
    url: { url: "https://deskohub-workspace-other.vercel.app" },
    ref: { ref: "feature/other" },
    flows: { flows: "admin" },
    pr: { preview_pr: "52" },
    deployment: { preview_deployment: "dpl_other51" },
    generation: { preview_generation: "f".repeat(64) },
    target: { preview_target: "0".repeat(64) },
    history: { preview_history: "d".repeat(64) },
    "stale intent": { preview_intent: "2" },
    "numeric intent": { preview_intent: 3 },
  };
  for (const change of Object.values(mismatches)) {
    await refusedOffline((input) => { Object.assign(input.inputs, change); });
  }
  // Unrelated selection or mode inputs never pass.
  for (const extra of [{ payment_provider: "nexi" }, { include_nightly_cases: "true" }, { allow_draft_preview: "true" }]) {
    await refusedOffline((input) => { Object.assign(input.inputs, extra); });
  }
  await refusedOffline((input) => { delete input.inputs.preview_intent; });
  await refusedOffline((input) => { input.inputs = new Proxy(input.inputs, {}); });
  await refusedOffline((input) => { input.inputs = Object.assign(Object.create({ marker: 1 }), input.inputs); });
  await refusedOffline((input) => { input.inputs = JSON.stringify(input.inputs); });
  await refusedOffline((input) => {
    Object.defineProperty(input.inputs, "sha", { get: () => input.target.head_sha, enumerable: true });
  });
});

test("stale or mixed settings are refused against their own inputs", async () => {
  // Settings moved on while the inputs still describe the old selection.
  const settings = {
    flows: "admin",
    headRef: "feature/other",
    origin: "https://deskohub-workspace-other.vercel.app",
    historyDigest: "d".repeat(64),
    intentGeneration: "4",
  };
  for (const [field, value] of Object.entries(settings)) {
    await refusedOffline((input) => { input[field] = value; });
  }
  await refusedOffline((input) => { input.target = { ...input.target, generation: "f".repeat(64) }; });
  // Both moved together to a canonical selection the run does not name.
  const fixture = activeRunFixture();
  const { input, target, key } = fixture;
  input.flows = "admin";
  input.inputs = dispatchInputs(target, key, { flows: "admin" });
  assert.equal(await verifyActivePreviewRun(input), false);
  assert.ok(fixture.calls.length > 0);
});

test("the selection and pins pass the sender's own validation first", async () => {
  const cases = [
    (input) => { input.flows = "none"; input.inputs.flows = "none"; },
    (input) => { input.flows = "admin,payments"; input.inputs.flows = "admin,payments"; },
    (input) => { input.headRef = "main"; input.inputs.ref = "main"; },
    (input) => { input.headRef = "dependabot/npm/x"; input.inputs.ref = "dependabot/npm/x"; },
    (input) => { input.origin = "https://deskohub-workspace-abc123.vercel.app/"; input.inputs.url = input.origin; },
    (input) => { input.origin = "http://deskohub-workspace-abc123.vercel.app"; input.inputs.url = input.origin; },
    (input) => { input.workflowId = "0987"; },
    (input) => { input.workflowId = 987; },
    (input) => { input.workflowSha = "D".repeat(40); input.env.GITHUB_SHA = input.workflowSha; input.env.GITHUB_WORKFLOW_SHA = input.workflowSha; },
    (input) => { input.workflowSha = input.target.head_sha; input.env.GITHUB_SHA = input.workflowSha; input.env.GITHUB_WORKFLOW_SHA = input.workflowSha; },
    (input) => { input.historyDigest = "C".repeat(64); input.inputs.preview_history = input.historyDigest; },
    (input) => { input.intentGeneration = "03"; input.inputs.preview_intent = "03"; },
    (input) => { input.target = { ...input.target, environment_id: "other" }; },
    (input) => { input.target = { ...input.target, extra: "x" }; },
    (input) => { input.githubToken = ""; },
    (input) => { input.githubToken = "token with spaces"; },
    (input) => { input.request = "fetch"; },
  ];
  for (const change of cases) await refusedOffline(change);
});

test("the workflow and main must be active, protected and at the reviewed SHA before and after", async () => {
  await refusedRead(({ workflow }) => { workflow.state = "disabled_manually"; });
  await refusedRead(({ workflow }) => { workflow.id = 988; });
  await refusedRead(({ branch }) => { branch.protected = false; });
  await refusedRead(({ branch }) => { branch.commit.sha = "a".repeat(40); });
  // Main moving after the run reads.
  const moved = await refusedRead(({ hooks, branch }) => {
    let reads = 0;
    hooks.read = (at) => {
      if (at === "branches/main" && ++reads === 2) {
        return Response.json({ ...branch, commit: { sha: "a".repeat(40) } });
      }
    };
  });
  assert.equal(moved.calls.length, 6);
  // The workflow disabled after the run reads.
  await refusedRead(({ hooks, workflow }) => {
    let reads = 0;
    hooks.read = (at) => {
      if (at === "actions/workflows/workspace-e2e.yml" && ++reads === 2) {
        return Response.json({ ...workflow, state: "disabled_manually" });
      }
    };
  });
  // Stops at the first doubt.
  const early = await refusedRead(({ workflow }) => { workflow.state = "deleted"; });
  assert.deepEqual(paths(early), ["actions/workflows/workspace-e2e.yml"]);
});

test("a finished, cancelled or superseded attempt is refused", async () => {
  await refusedRead(({ run, pinned }) => {
    for (const record of [run, pinned]) Object.assign(record, { status: "completed", conclusion: "success" });
  });
  await refusedRead(({ pinned }) => { Object.assign(pinned, { status: "completed", conclusion: "cancelled" }); });
  // A rerun started: the run now names a later attempt.
  await refusedRead(({ run }) => { run.run_attempt = 3; run.run_started_at = "2026-04-04T15:10:12Z"; run.updated_at = "2026-04-04T15:10:12Z"; });
  await refusedRead(({ run }) => { run.status = "completed"; run.conclusion = "failure"; });
  await refusedRead(({ run }) => { run.status = "in_progress"; run.conclusion = "success"; });
});

test("a foreign attempt, run, workflow or repository is refused", async () => {
  const foreign = {
    "attempt endpoint answers another attempt": ({ pinned }) => { pinned.run_attempt = 1; },
    "other run id": ({ pinned, run }) => { pinned.id = 4243; run.id = 4243; },
    "other workflow id": ({ pinned, run }) => { pinned.workflow_id = 988; run.workflow_id = 988; },
    "other workflow path": ({ pinned, run }) => {
      pinned.path = ".github/workflows/workspace-preview-request.yml";
      run.path = pinned.path;
    },
    "mixed paths": ({ run }) => { run.path = ".github/workflows/workspace-e2e.yml@refs/heads/main"; },
    "push event": ({ pinned }) => { pinned.event = "push"; },
    "branch run": ({ pinned }) => { pinned.head_branch = "feature/preview"; },
    "other main sha": ({ pinned, run }) => { pinned.head_sha = "a".repeat(40); run.head_sha = pinned.head_sha; },
    "fork head repository": ({ run }) => { run.head_repository.id = 1; },
    "other owner": ({ pinned }) => { pinned.repository.owner.id = 1; },
    "string id": ({ pinned }) => { pinned.id = "4242"; },
    "string attempt": ({ run }) => { run.run_attempt = "2"; },
  };
  for (const change of Object.values(foreign)) await refusedRead(change);
});

test("the title must name this exact target and flow selection", async () => {
  const titles = [
    (key) => "Workspace preview E2E " + key + " admin",
    (key) => "Workspace preview E2E " + key + " payments,admin ",
    (key) => "Workspace preview E2E " + "0".repeat(64) + " payments,admin",
    (key) => "workspace preview E2E " + key + " payments,admin",
    () => "Workspace E2E",
    () => null,
  ];
  for (const title of titles) {
    await refusedRead(({ run, pinned, key }) => { run.display_title = title(key); pinned.display_title = title(key); });
  }
  await refusedRead(({ run, key }) => { run.display_title = "Workspace preview E2E " + key + " admin"; });
});

test("both reads must agree on canonical, ordered and past timestamps and status", async () => {
  const cases = {
    "stale updated": ({ pinned }) => { pinned.updated_at = "2026-04-04T15:08:12Z"; },
    "other created": ({ run }) => { run.created_at = "2026-04-04T15:00:12Z"; },
    "other started": ({ run }) => { run.run_started_at = "2026-04-04T15:06:12Z"; },
    "other status": ({ run }) => { run.status = "queued"; },
    "fractional": ({ run, pinned }) => { run.updated_at = "2026-04-04T15:09:12.5Z"; pinned.updated_at = run.updated_at; },
    "offset": ({ run, pinned }) => { run.created_at = "2026-04-04T15:01:12+00:00"; pinned.created_at = run.created_at; },
    "invalid date": ({ run, pinned }) => { run.created_at = "2026-02-30T15:01:12Z"; pinned.created_at = run.created_at; },
    "missing started": ({ run, pinned }) => { run.run_started_at = null; pinned.run_started_at = null; },
    "started before created": ({ run, pinned }) => {
      run.run_started_at = "2026-04-04T15:00:12Z"; pinned.run_started_at = run.run_started_at;
    },
    "updated before started": ({ run, pinned }) => {
      run.updated_at = "2026-04-04T15:06:12Z"; pinned.updated_at = run.updated_at;
    },
    "future": ({ run, pinned }) => { run.updated_at = "2999-01-01T00:00:00Z"; pinned.updated_at = run.updated_at; },
  };
  for (const change of Object.values(cases)) await refusedRead(change);
});

test("incomplete, paginated, redirected or malformed replies are refused", async () => {
  const replies = [
    () => new Response("{}", { status: 404 }),
    () => new Response("not json", { status: 200 }),
    () => new Response(JSON.stringify([]), { status: 200 }),
    () => new Response("{}", { status: 200, headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } }),
    () => new Response("{}", { status: 301, headers: { location: "https://example.test/" } }),
    () => { throw new Error("socket closed with a synthetic token"); },
    () => ({ ok: true, status: 200, json: async () => ({}) }),
    () => Promise.reject(new TypeError("aborted")),
    () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
    () => new Response("x".repeat(2 * 1024 * 1024), { status: 200 }),
  ];
  const at = ["actions/workflows/workspace-e2e.yml", "branches/main", "actions/runs/4242/attempts/2", "actions/runs/4242"];
  for (const target of at) {
    for (const reply of replies) {
      await refusedRead(({ hooks }) => { hooks.read = (path) => (path === target ? reply() : undefined); });
    }
  }
  // A paginated reply is refused even when its first page is valid.
  for (const target of at) {
    const fixture = await refusedRead(({ hooks, workflow, branch, run, pinned }) => {
      const bodies = {
        [at[0]]: workflow, [at[1]]: branch, [at[2]]: pinned, [at[3]]: run,
      };
      hooks.read = (path) => path === target
        ? Response.json(bodies[path], { headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } })
        : undefined;
    });
    assert.equal(paths(fixture).at(-1), target);
  }
  // A redirected response or one from another URL is refused.
  await refusedRead(({ hooks, run }) => {
    hooks.read = (path) => {
      if (path !== "actions/runs/4242") return;
      const response = Response.json(run);
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
  });
  await refusedRead(({ hooks, run }) => {
    hooks.read = (path) => {
      if (path !== "actions/runs/4242") return;
      const response = Response.json(run);
      Object.defineProperty(response, "url", { value: "https://api.github.com/repositories/1/actions/runs/4242" });
      return response;
    };
  });
});

test("later attempts of a run are bound to their own attempt endpoint", async () => {
  const fixture = activeRunFixture({ attempt: 3 });
  assert.equal(await verifyActivePreviewRun(fixture.input), true);
  assert.deepEqual(paths(fixture), expectedPaths(4242, 3));
  // A claim for attempt 3 never accepts the run while it still shows attempt 2.
  await refusedRead(({ run, pinned }) => { run.run_attempt = 2; pinned.run_attempt = 2; }, { attempt: 3 });
});
