import assert from "node:assert/strict";
import { test } from "node:test";
import { readPreviewRunHistory } from "./preview-run-history.mjs";
import { coverageTarget, runHistory } from "./preview-run-history.test-utils.mjs";

const current = (id, state, flows = "admin", attempt = 1) => ({
  target: coverageTarget(), run_id: String(id), run_attempt: String(attempt), state, flows,
});

test("reread a complete protected workflow listing and match exact latest attempts, newest first", async () => {
  const { calls, input, make } = runHistory();
  make({ id: 321, flows: "payments" });
  make({ id: 123, attempt: 2, state: "failed" });
  make({ id: 97, state: "running" });
  make({ id: 333, forTarget: coverageTarget("52") });
  make({ id: 334, forTarget: { ...coverageTarget(), generation: "5".repeat(64) } });
  make({ id: 335, forTarget: { ...coverageTarget(), deployment_id: "dpl_Foreign" } });
  make({ id: 336 }).run.display_title = "Workspace E2E";
  assert.deepEqual(await readPreviewRunHistory(input), [
    current(97, "running"), current(123, "failed", "admin", 2), current(321, "passed", "payments"),
  ]);
  assert.equal(calls[0], "workflows/workspace-e2e.yml");
  assert.equal(calls.at(-1), calls[0]);
  assert.equal(calls[1], "workflows/987/runs?branch=main&event=workflow_dispatch&created=%3E%3D2026-04-04T15%3A00%3A00Z&per_page=100");
  assert.equal(calls.at(-2), calls[1]);
  assert.deepEqual(calls.filter(item => item.startsWith("runs/123")), [
    "runs/123/attempts/2", "runs/123/attempts/2/jobs?per_page=100", "runs/123",
  ]);
  assert.equal(calls.some(item => item.startsWith("runs/33")), false);
});

test("a complete empty listing is different from any missing or ambiguous listing", async () => {
  const { input, calls } = runHistory();
  assert.deepEqual(await readPreviewRunHistory(input), []);
  assert.equal(calls.length, 4);
});

test("only an explicit supersession can end a successful attempt without exercising flows", async () => {
  const { input, make } = runHistory();
  make({ id: 37, state: "superseded", flows: "all" });
  assert.deepEqual(await readPreviewRunHistory(input), [current(37, "superseded", "all")]);
});

test("old protected revisions cannot carry successes and a running attempt still blocks a duplicate", async () => {
  const { input, make } = runHistory();
  const revision = "a".repeat(40);
  make({ id: 37, revision });
  make({ id: 38, state: "running", revision });
  assert.deepEqual(await readPreviewRunHistory(input), [current(38, "running")]);
});

for (const [name, mutate] of Object.entries({
  "wrong workflow path": ({workflow}) => workflow.path = ".github/workflows/other.yml",
  "inactive workflow": ({workflow}) => workflow.state = "disabled_manually",
  "replaced workflow": ({workflow}) => workflow.id++,
  "unverified repository": ({run}) => run.repository.owner.id++,
  "foreign head": ({run}) => run.head_repository.id++,
  "untrusted branch": ({run}) => run.head_branch = "topic",
  "wrong workflow": ({run}) => run.workflow_id++,
  "unexpected event": ({run}) => run.event = "repository_dispatch",
  "unexpected workflow path": ({run}) => run.path = ".github/workflows/workspace-e2e.yml@refs/heads/feature",
  "reordered flows": ({run}) => run.display_title += ",payments",
  "duplicate flow": ({run}) => run.display_title += ",admin",
  "no flows": ({run}) => run.display_title = run.display_title.replace(" admin"," none"),
  "empty title": ({run}) => run.display_title = "",
  "malformed title": ({run}) => run.display_title = "Workspace preview E2E broken",
  "unverified creation": ({run}) => run.created_at = "2026-03-01T00:00:00Z",
  "future start": ({run}) => run.run_started_at = "2026-04-05T00:00:00Z",
  "unsafe id": ({run}) => run.id = Number.MAX_SAFE_INTEGER+1,
  "string attempt": ({run}) => run.run_attempt = "1",
  "failure on successful run": ({jobs}) => jobs[1].conclusion = "failure",
  "no confirmation": ({jobs}) => jobs.pop(),
  "no admission": ({jobs}) => jobs.shift(),
  "no exercised flows": ({jobs}) => jobs.splice(1,1),
  "extra confirmation": ({jobs}) => jobs.push({ ...jobs[2], id: 855 }),
  "wrong job digest": ({jobs}) => jobs[2].name = jobs[2].name.slice(0,-2) + "gg",
  "retired job": ({jobs}) => jobs[1].status = "cancelled",
  "duplicate job": ({jobs}) => jobs[0].id = jobs[1].id,
  "other attempt": ({jobs}) => jobs[2].run_attempt++,
  "other run": ({jobs}) => jobs[1].run_id++,
  "other commit": ({jobs}) => jobs[0].head_sha = "c".repeat(40),
  "early test": ({jobs}) => jobs[1].started_at = jobs[0].started_at,
  "early confirmation": ({jobs}) => jobs[2].started_at = jobs[1].started_at,
  "late job": ({jobs}) => jobs[2].completed_at = "2026-04-05T17:00:00Z",
  "ambiguous result": ({run}) => run.conclusion = "cancelled",
  "incomplete result": ({run}) => run.conclusion = null,
  "rerun without fresh proof": ({run,jobs}) => {
    run.run_attempt++;
    for (const job of jobs) job.run_attempt++;
  },
  "other flow proof": ({run}) => run.display_title = run.display_title.replace(" admin", " payments"),
  "duplicate run": ({make}) => make({id: 100}),
  "ambiguous ordering": ({make}) => make({start: 2, state:"failed"}),
  "overlapping completions": ({make}) => make({start: 4, state:"failed"}),
})) {
  test("cannot use " + name, async () => {
    const scenario = runHistory();
    mutate({ ...scenario, ...scenario.make() });
    assert.equal(await readPreviewRunHistory(scenario.input), undefined);
  });
}

test("any drift between listing, pinned attempt, jobs, latest attempt and relisting stops selection", async () => {
  for (const boundary of ["pinned", "jobs", "latest", "relist", "final"]) {
    const { input, make, hooks, workflow } = runHistory();
    const { run } = make();
    hooks.read = (path, calls) => {
      if (boundary === "pinned" && path.endsWith("attempts/1")) run.head_sha = "c".repeat(40);
      if (boundary === "jobs" && path.includes("jobs?")) run.run_attempt++;
      if (boundary === "latest" && path === "runs/100") run.updated_at = "2026-04-04T15:40:00Z";
      if (boundary === "relist" && path.includes("/runs?") && calls.length > 2) make({ state:"running" });
      if (boundary === "final" && path.startsWith("workflows/workspace") && calls.length > 1) workflow.state = "disabled";
    };
    assert.equal(await readPreviewRunHistory(input), undefined, boundary);
  }
});

test("incomplete or inconsistent pages cannot mean no runs", async () => {
  const cases = [
    () => Response.json({total_count:1,workflow_runs:[]}),
    () => Response.json({total_count:0,workflow_runs:{} }),
    () => Response.json({total_count:"0",workflow_runs:[]}),
    () => Response.json({workflow_runs:[]}),
    () => Response.json({total_count:101,workflow_runs:Array(101).fill({})}),
  ];
  for (const answer of cases) {
    const { input, hooks } = runHistory();
    hooks.read = path => path.includes("/runs?") ? answer() : undefined;
    assert.equal(await readPreviewRunHistory(input), undefined);
  }
});

test("every read is required and bounded", async () => {
  for (const index of [1,2,3,4,5,6,7]) {
    for (const answer of [
      () => new Response(null, {status:403}),
      () => Response.json({}, {headers:{link:'<https://example.test/>; rel="next"'}}),
      () => new Response(" ".repeat(1024 * 1024 + 1)),
      () => new Response("{"),
      () => { throw new Error("synthetic transport refusal"); },
      () => Object.defineProperty(Response.json({}),"redirected",{value:true}),
    ]) {
      const { input, make, calls, hooks } = runHistory();
      make();
      hooks.read = () => calls.length === index ? answer() : undefined;
      assert.equal(await readPreviewRunHistory(input), undefined);
      assert.equal(calls.length, index);
    }
  }
});

test("even a well-formed response from a changed URL or a paginated source is refused", async () => {
  for (const index of [1,2,3,4,5,6,7]) {
    for (const property of ["link", "url", "redirected"]) {
      const { input, make, calls } = runHistory();
      make();
      const request = async (...args) => {
        const response = await input.request(...args);
        if (calls.length === index) {
          if (property === "link") response.headers.set("link", "<https://example.test/>");
          else Object.defineProperty(response, property, {value:property === "url" ? "https://example.test/" : true});
        }
        return response;
      };
      assert.equal(await readPreviewRunHistory({...input,request}), undefined, property + " " + index);
    }
  }
});

test("copy once and send no request for malformed evidence inputs", async () => {
  for (const change of [
    {target:null}, {target:{...coverageTarget(),repository_id:"1"}}, {workflowId:987},
    {workflowId:"000987"}, {workflowId:"55e1"}, {workflowId:"9007199254740992"},
    {workflowSha:"D".repeat(40)}, {created:"2026-02-29T00:00:00Z"},
    {created:123}, {githubToken:""}, {githubToken:" "}, {request:undefined},
  ]) {
    const {input,calls}=runHistory();
    assert.equal(await readPreviewRunHistory({...input,...change}),undefined);
    assert.deepEqual(calls,[]);
  }
  const {input,make}=runHistory();
  make();
  const reading=readPreviewRunHistory(input);
  input.target.head_sha="c".repeat(40);
  input.request=undefined;
  input.workflowId="9";
  assert.deepEqual(await reading,[current(100,"passed")]);
});

test("job lists must be complete, for this attempt only, and free from contradictory receipts", async () => {
  for (const change of [
    page => page.total_count++,
    page => page.jobs[1].status = "in_progress",
    page => page.jobs[2].name = "Supersede" + page.jobs[2].name.slice("Confirm".length),
    page => page.jobs[2].name = "Exercise" + page.jobs[2].name.slice("Confirm".length),
    page => page.jobs[2].name += " ",
    page => page.jobs[1].head_sha = "b".repeat(40),
    page => page.jobs[0].completed_at = "2026-04-04T15:00:00Z",
    page => page.jobs[1].completed_at = undefined,
    page => page.jobs[0].conclusion = "skipped",
    page => page.jobs[2].conclusion = "failure",
    page => page.jobs[0].id = -1,
  ]) {
    const { input, make, hooks } = runHistory();
    const { jobs } = make();
    hooks.read = path => {
      if (!path.includes("/jobs?")) return;
      const page = {jobs, total_count:jobs.length};
      change(page);
      return Response.json(page);
    };
    assert.equal(await readPreviewRunHistory(input),undefined);
  }
});

test("cancelled, failed setup and skipped jobs can never hide an actual failure or credit any flows", async () => {
  for (const state of ["failed","running","superseded"]) {
    const { input, make } = runHistory();
    const { run, jobs } = make({state});
    if (state === "failed") jobs[0].conclusion = "failure";
    if (state === "running") run.conclusion = "success";
    if (state === "superseded") jobs[0].conclusion = "skipped";
    assert.equal(await readPreviewRunHistory(input),undefined);
  }
});

test("an older job proof cannot be copied to another deployment, commit, generation or PR", async () => {
  const target = coverageTarget();
  for (const forTarget of [
    coverageTarget("1"), {...target, deployment_id:"dpl_Elsewhere"},
    {...target,head_sha:"1".repeat(40)}, {...target,generation:"a".repeat(64)},
  ]) {
    const {input,make} = runHistory();
    const {jobs} = runHistory().make({forTarget});
    make().jobs.splice(0,3,...jobs);
    assert.equal(await readPreviewRunHistory(input),undefined);
  }
});

test("neither initial creation nor a run can rely on a time that has not occurred", async () => {
  const {input,make}=runHistory();
  make().run.updated_at="9999-12-30T00:00:00Z";
  assert.equal(await readPreviewRunHistory(input),undefined);
  const empty=runHistory();
  empty.input.created="9999-12-30T00:00:00Z";
  assert.equal(await readPreviewRunHistory(empty.input),undefined);
  assert.deepEqual(empty.calls,[]);
});

test("only another dispatch for this generation can change the next dispatch key", async () => {
  const { readPreviewCoverageHistory } = await import("./preview-run-history.mjs");
  const { make, input, records } = runHistory();
  const first = await readPreviewCoverageHistory(input);
  assert.deepEqual(first.runs, []);
  assert.match(first.historyDigest, /^[a-f0-9]{64}$/);
  make({ id: 101, forTarget: coverageTarget("52") });
  make({ id: 102, forTarget: { ...coverageTarget(), generation: "7".repeat(64) } });
  assert.deepEqual(await readPreviewCoverageHistory(input), first);
  const old = make({ id: 103, revision: "a".repeat(40) });
  const archived = await readPreviewCoverageHistory(input);
  assert.deepEqual(archived.runs, []);
  assert.notEqual(archived.historyDigest, first.historyDigest);
  const current = make({ id: 104, attempt: 2 });
  const after = await readPreviewCoverageHistory(input);
  assert.notEqual(after.historyDigest, archived.historyDigest);
  assert.deepEqual(after.runs, await readPreviewRunHistory(input));
  records.reverse();
  assert.deepEqual(await readPreviewCoverageHistory(input), after);
  const other = await readPreviewCoverageHistory({ ...input, workflowSha: "a".repeat(40) });
  assert.equal(other.historyDigest, after.historyDigest);
  assert.equal(other.runs[0].run_id, String(old.run.id));
  current.run.run_attempt++;
  current.run.status = "in_progress";
  current.run.conclusion = null;
  const retry = await readPreviewCoverageHistory(input);
  assert.equal(retry.historyDigest, after.historyDigest);
  assert.equal(retry.runs[0].state, "running");
  records.pop();
  assert.equal((await readPreviewCoverageHistory(input)).historyDigest, after.historyDigest);
  records.shift();
  assert.deepEqual(await readPreviewCoverageHistory(input), archived);
});

test("a dispatch key cannot survive ambiguous coverage evidence", async () => {
  const { readPreviewCoverageHistory } = await import("./preview-run-history.mjs");
  const { make, input, workflow } = runHistory();
  const active = make();
  active.run.display_title += "!";
  assert.equal(await readPreviewCoverageHistory(input), undefined);
  active.run.display_title = "Regular scheduled run";
  workflow.state = "disabled_manually";
  assert.equal(await readPreviewCoverageHistory(input), undefined);
  assert.equal(await readPreviewCoverageHistory({}), undefined);
});
