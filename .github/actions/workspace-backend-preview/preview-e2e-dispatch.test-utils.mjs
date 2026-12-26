import assert from "node:assert/strict";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { coverageTarget, workflowSha } from "./preview-run-history.test-utils.mjs";
import { ownerId, repository, repositoryId } from "./target.mjs";

export { coverageTarget, workflowSha };

const api = "https://api.github.com/repos/" + repository + "/";
export const dispatchUrl = api + "actions/workflows/987/dispatches";
export const githubToken = "synthetic-github-read";
export const dispatchToken = "synthetic-github-dispatch";
const source = { id: repositoryId, owner: { id: ownerId } };

/**
 * A synthetic GitHub for one dispatch. `hooks.read(key)` and
 * `hooks.dispatch(init)` may return a replacement response; `hooks.authorize`
 * replaces the approval answer. Every request is recorded in `calls`.
 */
export function dispatchFixture() {
  const target = coverageTarget();
  const key = evidenceDigest(["workspace-preview-e2e/v1", target]);
  const calls = [];
  const posts = [];
  const hooks = {};
  let authorizations = 0;
  const workflow = { id: 987, path: ".github/workflows/workspace-e2e.yml", state: "active" };
  const branch = { name: "main", commit: { sha: workflowSha }, protected: true };
  const run = {
    id: 4242, run_attempt: 1, workflow_id: 987, path: ".github/workflows/workspace-e2e.yml",
    event: "workflow_dispatch", head_branch: "main", head_sha: workflowSha,
    repository: structuredClone(source), head_repository: structuredClone(source),
    status: "queued", conclusion: null, display_title: "Workspace preview E2E " + key + " payments,admin",
  };
  const reply = {
    workflow_run_id: 4242,
    run_url: api + "actions/runs/4242",
    html_url: "https://github.com/" + repository + "/actions/runs/4242",
  };
  const request = async (url, init) => {
    calls.push({ url, init });
    if (init.method === "POST") {
      posts.push({ url, init, body: JSON.parse(init.body) });
      const replaced = await hooks.dispatch?.(init, posts);
      if (replaced) return replaced;
      return Response.json(reply);
    }
    assert.equal(init.method, "GET");
    assert.ok(url.startsWith(api));
    const path = url.slice(api.length);
    const replaced = await hooks.read?.(path, calls);
    if (replaced) return replaced;
    if (path === "actions/workflows/workspace-e2e.yml") return Response.json(workflow);
    if (path === "branches/main") return Response.json(branch);
    if (path === "actions/runs/" + run.id) return Response.json(run);
    return new Response("{}", { status: 404 });
  };
  const authorize = async (...args) => {
    authorizations++;
    assert.equal(args.length, 0);
    if (hooks.authorize) return hooks.authorize();
    return true;
  };
  const input = {
    target,
    headRef: "feature/preview",
    origin: "https://deskohub-workspace-abc123.vercel.app",
    flows: "payments,admin",
    workflowId: "987",
    workflowSha,
    historyDigest: "c".repeat(64),
    intentGeneration: "3",
    githubToken,
    dispatchToken,
    request,
    authorize,
  };
  return {
    target, key, calls, posts, hooks, workflow, branch, run, reply, input,
    authorizations: () => authorizations,
  };
}
