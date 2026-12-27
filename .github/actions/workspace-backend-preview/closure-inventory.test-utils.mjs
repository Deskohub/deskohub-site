// Share one simulated closed PR, branch, controller, and provider inventory
// across the action and the read-only review planner.
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { coordinatorConnector } from "./coordinator.test-utils.mjs";
import { createQueueGrantController, inspectClosedPreview, inspectPreviewDrain, planQueueGrantRemoval } from "./closure-controller.mjs";
import assert from "node:assert/strict";
import { approvalRecordKey, approvalRecordSchema } from "./approval-record.mjs";
import { buildRecordKey, buildRecordSchema } from "./build-record.mjs";
import { observePreviewClosure } from "./closure-inventory.mjs";
import { accessToken, bucket, desiredFor, queueName, repositoryId, sandbox, sha } from "./queue.test-utils.mjs";
import { ownerId, teamId, projectId } from "./target.mjs";

export const project = "stub-project";
export const workflowId = "12345";
export const repo = { id: repositoryId, owner: { id: ownerId, login: "Deskohub" }, full_name: "Deskohub/deskohub-site" };
export const fixture = () => {
  const world = sandbox();
  const records = new Map();
  const pulls = new Map();
  const branches = new Map();
  const calls = [];
  const metadata = {
    accounts: [], secrets: [], services: [], revisions: [], repositories: new Map(), registryState: world,
    policy: { version: 1, etag: "AQID", bindings: [] },
  };
  const approvals = { schema: approvalRecordSchema, repository_id: String(repositoryId), approvals: [] };
  records.set(approvalRecordKey, { generation: "444", body: approvals });
  const add = (number, merged = false) => {
    const desired = desiredFor(number);
    world.deploy(desired);
    const pr = String(number);
    const ref = desired.branch.head_ref;
    const closed_at = "2026-12-01T10:00:00Z";
    const pull = {
      number, state: "closed", closed_at, merged, merged_at: merged ? closed_at : null,
      head: { ref, sha: sha("a"), repo }, base: { ref: "main", repo },
    };
    pulls.set(pr, pull);
    const row = {
      repository_id: String(repositoryId), pr_number: pr, head_ref: ref, head_sha: sha("a"),
      vercel_deployment_id: "dpl_stub" + pr, neon_project_id: project, neon_branch_id: "br-stub-" + pr,
    };
    approvals.approvals.push(row);
    const branch = {
      name: desired.branch.neon_branch_name, id: row.neon_branch_id,
      project_id: project, default: false, primary: false, current_state: "ready",
    };
    branches.set(branch.id, branch);
    const build = { generation: "123", body: {
      schema: buildRecordSchema, repository_id: String(repositoryId), environment_id: desired.environment_id,
      pr_number: pr, workflow_id: workflowId, owner: null,
    } };
    records.set(buildRecordKey(desired.environment_id), build);
    return { desired, row, branch, build, pull, queue: queueName(desired, previewQueueTopics[0]) };
  };
  const request = async (input, init) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    calls.push([url.hostname, path, init.method ?? "GET"]);
    if (url.hostname === "api.vercel.com") {
      world.duringScan?.("deployments");
      const reply = world.vercel?.(url, init);
      if (reply) return reply;
      if (path === "/v2/oauth/access_token") {
        return Response.json({ token_type: "Bearer", access_token: "stub-vercel" });
      }
      if (path === "/v9/projects/" + projectId) {
        return Response.json({ id: projectId, accountId: teamId, ssoProtection: { deploymentType: "preview" } });
      }
      if (path === "/v7/deployments") {
        return Response.json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
      }
      if (path.startsWith("/v13/deployments/")) {
        return Response.json({ error: { code: "not_found", message: "Deployment not found" } }, { status: 404 });
      }
      throw new Error("unexpected Vercel read");
    }
    if (url.hostname === "api.github.com") {
      if (path.endsWith("/pulls")) {
        const head = url.searchParams.get("head");
        return Response.json([...pulls.values()].filter(
          (pull) => pull.state === "open" && head === "Deskohub:" + pull.head.ref
        ));
      }
      return Response.json(pulls.get(path.split("/").at(-1)));
    }
    if (url.hostname === "console.neon.tech") {
      world.duringNeon?.();
      if (path.endsWith("/branches")) return Response.json({ branches: [...branches.values()], pagination: {} });
      const branch = branches.get(path.split("/").at(-1));
      return branch ? Response.json({ branch }) : Response.json(
        { code: "BRANCH_NOT_FOUND", message: "branch not found" }, { status: 404 }
      );
    }
    if (url.hostname === "cloudresourcemanager.googleapis.com") {
      world.duringScan?.("policy");
      return Response.json(metadata.policy);
    }
    if (url.hostname === "artifactregistry.googleapis.com") {
      assert.equal(init.method, "GET");
      const [name, suffix] = path.slice(4).split(/(?=\/dockerImages|\/packages\/backend\/tags)/);
      const repository = metadata.repositories.get(name);
      world.duringScan?.("repository");
      if (!repository) return Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
      if (suffix === "/dockerImages") return Response.json({ dockerImages: repository.images });
      if (suffix === "/packages/backend/tags") return Response.json({ tags: repository.tags });
      assert.equal(suffix, undefined);
      return Response.json(repository.policy);
    }
    if (url.searchParams.has("fields") && ["run.googleapis.com", "iam.googleapis.com", "secretmanager.googleapis.com"].includes(url.hostname)) {
      const collection = url.searchParams.get("fields").split("(")[0];
      if (url.searchParams.get("fields").includes("containers(image)")) {
        world.duringImageScan?.(collection);
        return Response.json({ [collection]: metadata.images?.[collection] ?? [] });
      }
      world.duringScan?.(collection);
      return Response.json({ [collection]: metadata[collection] });
    }
    const base = "/storage/v1/b/" + bucket;
    if (path === base) return Response.json({ name: bucket, projectNumber: "759037106024" });
    if (path.startsWith(base + "/o/")) {
      const name = path.slice(base.length + 3);
      if (name.startsWith("preview-")) {
        const record = records.get(name);
        if (!record) return new Response(null, { status: 404 });
        const { generation, body } = record;
        if (!url.searchParams.has("alt")) return Response.json({ name, bucket, generation });
        return Response.json(body, { headers: { "x-goog-generation": generation } });
      }
    }
    return world.request(input, init);
  };
  const observe = ({ desired }, options = {}) => observePreviewClosure({
    desired, request, githubToken: "fake-github", neonAccessToken: "fake-neon",
    vercelCredentials: {
      VERCEL_CLIENT_ID: "stub-id", VERCEL_CLIENT_SECRET: "stub-secret", VERCEL_INSTALLATION_ID: "stub-installation",
    },
    sandboxAccessToken: accessToken, neonProjectId: project, workflowId, ...options,
  });
  return { world, records, approvals, pulls, branches, calls, add, observe, metadata, request };
};

export const controller = (suite, pr) => {
  const run = {
    id: Number(pr.row.pr_number) + 100, run_attempt: 1, workflow_id: Number(workflowId),
    path: ".github/workflows/workspace-preview-request.yml", event: "workflow_dispatch",
    head_branch: "main", head_sha: sha("c"), repository: repo, head_repository: repo,
    status: "in_progress", conclusion: null,
  };
  const env = {
    GITHUB_EVENT_NAME: run.event, GITHUB_REPOSITORY: repo.full_name,
    GITHUB_REPOSITORY_ID: String(repositoryId), GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
    GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true",
    GITHUB_WORKFLOW_REF: repo.full_name + "/" + run.path + "@refs/heads/main",
    GITHUB_WORKFLOW_SHA: run.head_sha, GITHUB_SHA: run.head_sha,
    GITHUB_RUN_ID: String(run.id), GITHUB_RUN_ATTEMPT: "1",
    WORKSPACE_PREVIEW_MODE: "on-demand", PR_NUMBER: pr.row.pr_number, HEAD_SHA: pr.row.head_sha,
  };
  const lease = {
    pool_name: "dotypos-sandbox", shard_count: 4, allocated_shard: 1, acquired: true,
    preview_branch: pr.row.head_ref, repository: repo.full_name, run_id: String(run.id), run_attempt: "1",
  };
  const events = [];
  const query = async (_, [pool, branch]) => {
    events.push("lease");
    return { rows: pool === lease.pool_name && branch === lease.preview_branch ? [lease] : [] };
  };
  const request = async (input, init) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/actions/runs/")) {
      events.push("run");
      assert.ok(["", "/attempts/1"].some((suffix) => path === "/repos/" + repo.full_name + "/actions/runs/" + run.id + suffix));
      return Response.json(run);
    }
    events.push(path);
    if (url.hostname === "storage.googleapis.com") {
      const expected = path.includes(approvalRecordKey) || path.endsWith(bucket) ? null : accessToken;
      const auth = new Headers(init.headers).get("authorization");
      if (path.includes(approvalRecordKey)) assert.equal(auth, "Bearer stub-approval");
      if (expected) assert.equal(auth, "Bearer " + expected);
    }
    return suite.request(input, init);
  };
  const dispatch = (inspect, extra) => inspect({
    env, query: assert.fail, connectCoordinator: coordinatorConnector(query), request, workflowId, neonProjectId: project, sandboxAccessToken: accessToken,
    approvalAccessToken: "stub-approval",
    credentials: {
      GH_TOKEN: "fake-github", NEON_API_KEY: "fake-neon",
      VERCEL_CLIENT_ID: "stub-id", VERCEL_CLIENT_SECRET: "stub-secret", VERCEL_INSTALLATION_ID: "stub-installation",
    },
    ...extra,
  });
  return {
    env, run, lease, events, query,
    readers: () => dispatch((input) => input),
    inspect: (extra) => dispatch(inspectClosedPreview, extra),
    drain: (extra) => dispatch(inspectPreviewDrain, extra),
    grants: (extra) => dispatch(createQueueGrantController, extra),
    plan: (extra) => dispatch(planQueueGrantRemoval, extra),
  };
};
