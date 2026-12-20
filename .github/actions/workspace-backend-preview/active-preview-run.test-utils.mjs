import assert from "node:assert/strict";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { coverageTarget, workflowSha } from "./preview-run-history.test-utils.mjs";
import { ownerId, repository, repositoryId } from "./target.mjs";

export { coverageTarget, workflowSha };

const api = "https://api.github.com/repos/" + repository + "/";
const path = ".github/workflows/workspace-e2e.yml";
const source = { id: repositoryId, owner: { id: ownerId } };
export const githubToken = "synthetic-github-read";

/** The ten dispatch inputs the sender would produce for `target`. */
export const dispatchInputs = (target, key, overrides = {}) => ({
  sha: target.head_sha,
  url: "https://deskohub-workspace-abc123.vercel.app",
  ref: "feature/preview",
  flows: "payments,admin",
  preview_pr: target.pr_number,
  preview_deployment: target.deployment_id,
  preview_generation: target.generation,
  preview_target: key,
  preview_history: "c".repeat(64),
  preview_intent: "3",
  ...overrides,
});

/**
 * A synthetic GitHub for one active E2E run attempt. `hooks.read(path, calls)`
 * may return a replacement response. Every request is recorded in `calls`.
 */
export function activeRunFixture({ attempt = 2, runId = 4242, target = coverageTarget() } = {}) {
  const key = evidenceDigest(["workspace-preview-e2e/v1", target]);
  const calls = [];
  const hooks = {};
  const workflow = { id: 987, path, state: "active" };
  const branch = { name: "main", commit: { sha: workflowSha }, protected: true };
  const run = {
    id: runId, run_attempt: attempt, workflow_id: 987, path,
    event: "workflow_dispatch", head_branch: "main", head_sha: workflowSha,
    repository: structuredClone(source), head_repository: structuredClone(source),
    status: "in_progress", conclusion: null,
    display_title: "Workspace preview E2E " + key + " payments,admin",
    created_at: "2026-04-04T15:01:12Z", run_started_at: "2026-04-04T15:07:12Z", updated_at: "2026-04-04T15:09:12Z",
  };
  // The attempt endpoint and the run endpoint each answer with their own copy.
  const pinned = structuredClone(run);
  const request = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, "Bearer " + githubToken);
    assert.ok(url.startsWith(api));
    const at = url.slice(api.length);
    const replaced = await hooks.read?.(at, calls);
    if (replaced) return replaced;
    if (at === "actions/workflows/workspace-e2e.yml") return Response.json(workflow);
    if (at === "branches/main") return Response.json(branch);
    if (at === "actions/runs/" + runId + "/attempts/" + attempt) return Response.json(pinned);
    if (at === "actions/runs/" + runId) return Response.json(run);
    return new Response("{}", { status: 404 });
  };
  const env = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: repository,
    GITHUB_REPOSITORY_ID: String(repositoryId),
    GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_WORKFLOW_REF: repository + "/" + path + "@refs/heads/main",
    GITHUB_SHA: workflowSha,
    GITHUB_WORKFLOW_SHA: workflowSha,
    GITHUB_RUN_ID: String(runId),
    GITHUB_RUN_ATTEMPT: String(attempt),
    WORKSPACE_PREVIEW_MODE: "on-demand",
    RUNNER_TEMP: "/synthetic/runner",
  };
  const input = {
    env,
    inputs: dispatchInputs(target, key),
    target,
    headRef: "feature/preview",
    origin: "https://deskohub-workspace-abc123.vercel.app",
    flows: "payments,admin",
    workflowId: "987",
    workflowSha,
    historyDigest: "c".repeat(64),
    intentGeneration: "3",
    runId: String(runId),
    attempt: String(attempt),
    githubToken,
    request,
  };
  return { target, key, calls, hooks, workflow, branch, run, pinned, input };
}
