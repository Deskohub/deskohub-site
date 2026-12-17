import assert from "node:assert/strict";
import { previewEnvironmentId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { repositoryId, ownerId, repository } from "./target.mjs";

export const coverageTarget = (pr = "51") => ({
  pr_number: pr, environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
  head_sha: "b".repeat(40), deployment_id: "dpl_requested" + pr, generation: "e".repeat(64),
});

const path = ".github/workflows/workspace-e2e.yml";
const source = { id: repositoryId, owner: { id: ownerId } };
export const workflowSha = "d".repeat(40);

export function runHistory(target = coverageTarget(), main = workflowSha, token = "synthetic-github", date = "2026-04-04") {
  const time = minute => date + "T15:" + String(minute).padStart(2, "0") + ":12Z";
  const calls = [];
  const hooks = {};
  const records = [];
  const workflow = { id: 987, path, state: "active" };
  const make = ({ flows = "admin", forTarget = target, state = "passed",
    start = records.length * 5 + 2, attempt = 1, revision = main, id = 100 + records.length } = {}) => {
    const key = evidenceDigest(["workspace-preview-e2e/v1", forTarget]);
    const title = "Workspace preview E2E " + key + " " + flows;
    const run = {
      id, path, workflow_id: workflow.id, run_attempt: attempt, event: "workflow_dispatch",
      head_sha: revision, head_branch: "main", repository: structuredClone(source), head_repository: structuredClone(source),
      display_title: title, created_at: time(1), run_started_at: time(start), updated_at: time(start + 3),
      status: state === "running" ? "in_progress" : "completed",
      conclusion: state === "running" ? null : state === "failed" ? "failure" : "success",
    };
    const proof = evidenceDigest([key, flows, workflow.id, revision, id, attempt]);
    const job = (name, index, conclusion = "success") => ({
      id: id * 10 + index, name: name + " Workspace preview E2E " + proof,
      run_id: id, run_attempt: attempt, head_sha: revision, status: "completed", conclusion,
      started_at: time(start + index), completed_at: time(start + index + 1),
    });
    const jobs = state === "superseded" ? [job("Supersede", 0)] : [
      job("Verify", 0), job("Exercise", 1, state === "failed" ? "failure" : "success"),
      ...(state === "failed" ? [] : [job("Confirm", 2)]),
    ];
    const record = { run, jobs };
    records.push(record);
    return record;
  };
  const request = async (target, init) => {
    const url = new URL(target);
    const root = "/repos/" + repository + "/actions/";
    assert.equal(url.origin, "https://api.github.com");
    assert.ok(url.pathname.startsWith(root));
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, "Bearer " + token);
    const key = url.pathname.slice(root.length) + url.search;
    calls.push(key);
    const event = await hooks.read?.(key, calls);
    if (event) return event;
    if (key === "workflows/workspace-e2e.yml") return Response.json(workflow);
    if (key.startsWith("workflows/987/runs?")) {
      const listing = records.map(record => record.run);
      return Response.json({ total_count: listing.length, workflow_runs: listing });
    }
    for (const { run, jobs } of records) {
      const here = "runs/" + run.id;
      const attempt = here + "/attempts/" + run.run_attempt;
      if (key === here || key === attempt) return Response.json(run);
      if (key === attempt + "/jobs?per_page=100") return Response.json({ total_count: jobs.length, jobs });
    }
    assert.fail("Unexpected GitHub request");
  };
  const input = {
    target, workflowSha: main, workflowId: "987", created: "2026-04-04T15:00:00.189455Z",
    request, githubToken: token,
  };
  return { calls, records, hooks, workflow, make, input };
}
