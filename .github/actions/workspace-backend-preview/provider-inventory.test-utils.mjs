import { deployFoundationResources } from "./foundation.test-utils.mjs";
import { previewRegistryRow } from "./registry-state.test-utils.mjs";
import { putServiceGrants } from "./service-grants.test-utils.mjs";
import { deployFrontendGrant, frontendFederation } from "./frontend-access.test-utils.mjs";
import { putServiceRow, sandbox as cloudRunSandbox } from "./cloud-run.test-utils.mjs";
import { sandbox as queueSandbox } from "./queue.test-utils.mjs";
import { deployQueueGrants } from "./published-queues.test-utils.mjs";
import { coordinatorConnector } from "./coordinator.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { digestOf, image, immutableRepository, labelsFor, publishedCollection, registry, registryKey, registryStateRead } from "./registry.test-utils.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import assert from "node:assert/strict";
import {
  desiredPreviewEnvironment, previewRecordStack, previewSandboxProjectNumber, previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { describePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";
import { previewProviderInventory } from "./provider-inventory.mjs";

// A synthetic GitHub, Vercel and Neon. Every value is a stub; nothing here
// reaches a real provider.
export const repositoryId = 1015951989;
const ownerId = 361691508;
export const repository = "Deskohub/deskohub-site";
export const projectId = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const teamId = "team_MgMQ4MEWijWnYa1R48C2JU5e";
export const neonProject = "integration-project";
const deploymentEnvironment = "Preview – deskohub-workspace-site";
export const credentials = {
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
  NEON_API_KEY: "stub-neon-key",
};
export const mintedToken = "stub-minted-token";
export const liveEnv = {
  GITHUB_REPOSITORY: repository,
  GITHUB_REPOSITORY_ID: String(repositoryId),
  GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
};
export const sha = (char) => char.repeat(40);
export const roles = ["api", "tasks-worker", "scheduler-worker"];
const repo = { full_name: repository, id: repositoryId, owner: { id: ownerId } };

export const emptyWorld = () => ({
  prs: new Map(),
  deployments: new Map(),
  githubDeployments: [],
  statuses: new Map(),
  branches: new Map(),
  endpoints: new Map(),
  project: {
    id: projectId,
    accountId: teamId,
    ssoProtection: { deploymentType: "preview" },
  },
});

export const openPr = (world, number, headSha, headRef = `feat/pr-${number}`) => {
  world.prs.set(number, {
    number,
    state: "open",
    closed_at: null,
    merged_at: null,
    merged: false,
    draft: false,
    user: { login: "developer" },
    head: { ref: headRef, sha: headSha, repo },
    base: { ref: "main", repo },
    body: "## E2E flows\n- admin\n",
    labels: [],
  });
};

export const writerFingerprint = (pr) =>
  previewDatabaseEndpoint(`postgresql://ep-pr-${pr}.eu-central-1.aws.neon.tech/neondb`);

export const host = (number, headSha) =>
  `workspace-pr${number}-${headSha.slice(0, 6)}.vercel.app`;

/** What Vercel's Git integration and the Neon integration record for a head. */
export const integrationReady = (
  world, number, headSha, headRef = `feat/pr-${number}`, overrideId,
) => {
  const deploymentId = overrideId ?? `dpl_${number}x${headSha.slice(0, 6)}`;
  const url = overrideId
    ? `workspace-pr${number}-${headSha.slice(-12)}.vercel.app`
    : host(number, headSha);
  world.deployments.set(deploymentId, {
    id: deploymentId,
    projectId,
    ownerId: teamId,
    target: null,
    public: false,
    readyState: "READY",
    url,
    gitSource: {
      type: "github",
      repoId: repositoryId,
      prId: number,
      ref: headRef,
      sha: headSha,
    },
  });
  const recordId = 1000 + world.githubDeployments.length;
  world.githubDeployments.push({
    ref: headSha,
    id: recordId,
    created_at: "2026-12-01T00:00:00Z",
    creator: { login: "vercel[bot]" },
    sha: headSha,
    environment: deploymentEnvironment,
  });
  world.statuses.set(recordId, [
    {
      id: recordId * 10,
      created_at: "2026-12-01T00:00:00Z",
      creator: { login: "vercel[bot]" },
      state: "success",
      environment_url: `https://${url}`,
    },
  ]);
  const branchId = `br-pr-${number}`;
  world.branches.set(branchId, {
    id: branchId,
    project_id: neonProject,
    name: `preview/${headRef}`,
    current_state: "ready",
    default: false,
    primary: false,
    parent_id: "br-main",
  });
  world.endpoints.set(branchId, [
    {
      id: `ep-pr-${number}`,
      type: "read_write",
      branch_id: branchId,
      project_id: neonProject,
      host: `ep-pr-${number}.eu-central-1.aws.neon.tech`,
    },
  ]);
  return {
    repository_id: repositoryId,
    pr_number: number,
    head_sha: headSha,
    head_ref: headRef,
    vercel_deployment_id: deploymentId,
    neon_project_id: neonProject,
    neon_branch_id: branchId,
  };
};

/** A request function over the world that logs `METHOD host/path`. */
export const providers = (world, calls = []) => async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method ?? "GET";
  calls.push(`${method} ${url.host}${url.pathname}`);
  const segments = url.pathname.split("/");
  if (url.origin === "https://api.vercel.com") {
    if (url.pathname === "/v2/oauth/access_token") {
      return Response.json({ token_type: "Bearer", access_token: mintedToken });
    }
    assert.equal(options.headers.Authorization, `Bearer ${mintedToken}`);
    if (url.pathname.startsWith("/v13/deployments/")) {
      const record = world.deployments.get(segments[3]) ??
        Array.from(world.deployments.values()).find((deployment) => deployment.url === segments[3]);
      return record ? Response.json(record) : new Response(null, { status: 404 });
    }
    if (url.pathname === `/v9/projects/${projectId}`) {
      return Response.json(world.project);
    }
    if (url.pathname.startsWith("/v4/aliases/")) {
      return new Response(null, { status: 404 });
    }
  }
  if (url.origin === "https://api.github.com") {
    assert.equal(options.headers.Authorization, `Bearer ${credentials.GH_TOKEN}`);
    const pulls = `/repos/${repository}/pulls`;
    if (url.pathname === pulls) {
      const open = Array.from(world.prs.values()).filter((pr) =>
        pr.state === url.searchParams.get("state") && "Deskohub:" + pr.head.ref === url.searchParams.get("head")
      );
      return Response.json(open);
    }
    if (url.pathname.startsWith(pulls + "/")) {
      const pr = world.prs.get(Number(segments.at(-1)));
      return pr ? Response.json(pr) : new Response(null, { status: 404 });
    }
    const base = `/repos/${repository}/deployments`;
    if (url.pathname === base) {
      return Response.json(
        world.githubDeployments.filter(
          (record) =>
            record.sha === url.searchParams.get("sha") &&
            record.environment === url.searchParams.get("environment")
        )
      );
    }
    const statuses = /^\/repos\/.+\/deployments\/(\d+)\/statuses$/.exec(
      url.pathname
    );
    if (statuses) return Response.json(world.statuses.get(Number(statuses[1])) ?? []);
  }
  if (url.origin === "https://console.neon.tech") {
    assert.equal(options.headers.Authorization, `Bearer ${credentials.NEON_API_KEY}`);
    if (url.pathname === "/api/v2/projects/" + neonProject + "/branches") {
      return Response.json({ branches: [...world.branches.values()], pagination: {} });
    }
    const match = /^\/api\/v2\/projects\/([^/]+)\/branches\/([^/]+)(\/endpoints)?$/.exec(
      url.pathname
    );
    const branch = match && world.branches.get(match[2]);
    if (!branch || branch.project_id !== match[1]) {
      return new Response(null, { status: 404 });
    }
    return Response.json(
      match[3] ? { endpoints: world.endpoints.get(branch.id) ?? [] } : { branch }
    );
  }
  assert.fail(`Unexpected provider lookup ${method} ${url.host}`);
};

export const read = (world) => (env) => {
  const pr = world.prs.get(Number(env.PR_NUMBER));
  return pr ? describePreviewRequest(pr, env) : { ok: false, reason: "pr-unreadable" };
};

/** The request a resolver accepted from the live PR at that moment. */
export const accept = (world, number) => {
  const described = read(world)({ ...liveEnv, PR_NUMBER: String(number) });
  assert.equal(described.ok, true);
  return {
    ...described.request,
    environment: desiredPreviewEnvironment(described.request),
  };
};

export const missingResources = (url) => {
  if (url.host === "storage.googleapis.com") {
    const bucket = "deskohub-workspace-sandbox-preview-environments-state";
    if (url.pathname === `/storage/v1/b/${bucket}/o` && url.searchParams.has("prefix")) {
      return Response.json({});
    }
    return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
  }
  return Response.json(
    url.host === "europe-west1-docker.pkg.dev"
      ? { errors: [{ code: "MANIFEST_UNKNOWN" }] }
      : { error: { code: 404, status: "NOT_FOUND" } },
    { status: 404 }
  );
};

const projectPolicyUrl = `https://cloudresourcemanager.googleapis.com/v3/projects/${previewSandboxProjectNumber}:getIamPolicy`;
const projectPolicyResponse = (init, policy) => {
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), { options: { requestedPolicyVersion: 3 } });
  return Response.json(policy);
};

export const setup = () => {
  const world = emptyWorld();
  const federation = frontendFederation();
  const projectPolicy = { etag: "test" };
  const approvals = [];
  const records = new Map();
  const repositories = new Map();
  const registryState = queueSandbox();
  const runs = new Map();
  const integrations = providers(world, []);
  const repo = { id: repositoryId, owner: { id: ownerId } };
  const workflowId = "321";
  const bucket = "deskohub-workspace-sandbox-preview-environments-state";
  const root = "/storage/v1/b/" + bucket;
  const add = (number, head, building) => {
    openPr(world, number, head);
    approvals.push(integrationReady(world, number, head));
    const requested = accept(world, number);
    const policy = immutableRepository(requested.environment);
    repositories.set("/v1/" + policy.name, policy);
    registryState.putObject(registryKey(requested.environment), previewRegistryRow(requested.environment, policy.createTime));
    const id = requested.environment.environment_id;
    const name = "preview-builds/v1/" + id + ".json";
    const runId = 500 + number;
    const record = {
      schema: "workspace-preview-build/v1",
      repository_id: String(repositoryId),
      pr_number: String(number),
      environment_id: id,
      workflow_id: workflowId,
      owner: building ? {
        run_id: String(runId), run_attempt: "1", workflow_sha: sha("f"), head_sha: building,
      } : null,
    };
    const entry = { record, generation: String(100 + number), name };
    records.set(root + "/o/" + encodeURIComponent(name), entry);
    const run = {
      repository: repo, head_repository: repo, head_sha: sha("f"), head_branch: "main",
      path: ".github/workflows/workspace-preview-request.yml", event: "workflow_dispatch",
      id: runId, workflow_id: Number(workflowId), run_attempt: 1,
      status: "in_progress", conclusion: null,
    };
    runs.set(String(runId), run);
    return { requested, entry, run };
  };
  const deploymentRequestToken = "stub-deployment-reader";
  const receiptAccessToken = "stub-closure-reader";
  const writes = [];
  const images = {};
  const requestFor = (onImageRead) => async (input, options) => {
    const url = new URL(input);
    if (options?.headers?.Authorization === "Bearer " + receiptAccessToken) {
      assert.equal(url.host, "storage.googleapis.com");
      assert.equal(options.method, "GET");
      assert.equal(url.pathname, root + "/o");
      assert.match(url.searchParams.get("prefix"), /^preview-drain(s|-confirmations)\/v1\//);
      return Response.json({});
    }
    if (options?.headers?.Authorization === "Bearer " + deploymentRequestToken) {
      assert.equal(url.host, "storage.googleapis.com");
      assert.equal(options.method, "GET");
      if (url.pathname === root) return Response.json({ name: bucket, projectNumber: "759037106024" });
      assert.equal(url.pathname, root + "/o");
      assert.match(url.searchParams.get("prefix"), /^preview-deployment-(requests|confirmations)\/v1\//);
      return Response.json({});
    }
    if (registryStateRead(url)) return registryState.request(input, options);
    if (url.href === projectPolicyUrl) return projectPolicyResponse(options, projectPolicy);
    if (url.hostname === "artifactregistry.googleapis.com") {
      assert.equal(options.method, "GET");
      const repository = repositories.get(url.pathname);
      return repository ? Response.json(repository) : publishedCollection(url, repositories, images) ?? missingResources(url);
    }
    const environment = { name: "workspace-backend-preview", id: 33 };
    const user = { type: "User", id: 11 };
    if (url.pathname.endsWith("/environments/" + environment.name)) {
      return Response.json({ ...environment, protection_rules: [
        { type: "required_reviewers", reviewers: [{ type: "User", reviewer: user }] },
      ] });
    }
    if (url.pathname.endsWith("/approvals")) {
      return Response.json([{ state: "approved", user, environments: [environment] }]);
    }
    if (url.host === "api.github.com" && url.pathname.includes("/actions/runs/")) {
      const id = url.pathname.split("/actions/runs/")[1].split("/")[0];
      return Response.json(runs.get(id));
    }
    if (["api.vercel.com", "console.neon.tech", "api.github.com"].includes(url.host)) {
      return integrations(input, options);
    }
    if (url.host === "storage.googleapis.com") {
      if (options.method === "POST") {
        const name = url.searchParams.get("name");
        const entry = records.get(root + "/o/" + encodeURIComponent(name));
        writes.push(name);
        if (!entry || url.searchParams.get("ifGenerationMatch") !== entry.generation) {
          return new Response(null, { status: 412 });
        }
        entry.record = JSON.parse(options.body);
        entry.generation = String(Number(entry.generation) + 1);
        return Response.json({ bucket, name, generation: entry.generation });
      }
      if (url.pathname === root) return Response.json({ name: bucket, projectNumber: "759037106024" });
      if (url.pathname === root + "/o" && url.searchParams.has("versions")) {
        const name = url.searchParams.get("prefix");
        const live = records.get(root + "/o/" + encodeURIComponent(name));
        if (live) return Response.json({ items: [{ name, bucket, generation: live.generation }] });
      }
      const entry = records.get(url.pathname);
      if (entry) {
        if (entry.unavailable) return new Response(null, { status: 503 });
        const { name, generation, record } = entry;
        if (url.searchParams.get("alt") === "media") {
          return Response.json(record, { headers: { "x-goog-generation": generation } });
        }
        return Response.json({ name, bucket, generation });
      }
    }
    if (url.host.endsWith("-docker.pkg.dev")) {
      onImageRead?.();
      if (Object.keys(images).length) return registry(images).request(input, options);
    }
    return missingResources(url);
  };
  const inventory = (onImageRead) => previewProviderInventory({
    approvals, credentials, sandboxAccessToken: "sandbox-stub", buildWorkflowId: workflowId,
    request: requestFor(onImageRead),
  });
  const publish = ({ requested: { environment } }) => {
    const artifact = image({ labels: labelsFor(environment) });
    images[environment.version.image_tag] = artifact;
    return digestOf(artifact.manifest);
  };
  const controller = ({ requested, run }, onImageRead) => ({
    env: {
      ...liveEnv, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true", GITHUB_WORKFLOW_REF: repository + "/" + run.path + "@refs/heads/main",
      GITHUB_RUN_ID: String(run.id), GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: run.head_sha, GITHUB_WORKFLOW_SHA: run.head_sha,
      PR_NUMBER: String(requested.pr_number), HEAD_SHA: requested.head_sha,
      WORKSPACE_PREVIEW_MODE: "on-demand",
    },
    workflowId, requested, credentials, sandboxAccessToken: "sandbox-stub",
    deploymentRequestToken, receiptAccessToken,
    readPr: (number) => world.prs.get(Number(number)),
    readApprovals: async () => approvals,
    readLease: async () => ({
      repository, run_id: String(run.id), run_attempt: "1", preview_branch: requested.head_ref,
    }),
    request: requestFor(onImageRead),
  });
  return { world, add, inventory, controller, publish, writes, approvals, federation, projectPolicy, repositories, registryState, images };
};

// The approval reader gets a separate read-only identity. Never pass it
// to the build record writer, registry or another provider.
export const protectedRun = (suite, candidate) => {
  const original = suite.controller(candidate);
  const branch = candidate.requested.head_ref;
  const lease = {
    pool_name: "dotypos-sandbox", shard_count: 3, allocated_shard: Number(candidate.requested.pr_number),
    acquired: true, repository, run_id: String(candidate.run.id), run_attempt: "1", preview_branch: branch,
  };
  const bucket = "deskohub-workspace-sandbox-preview-environments-state";
  const name = "preview-approvals/v1/1015951989.json";
  const root = "/storage/v1/b/" + bucket;
  const deploymentRequestToken = "stub-deployment-reader";
  const receiptAccessToken = "stub-closure-reader";
  const approvalAccessToken = "stub-approval-reader";
  const reads = { leases: 0, approvals: 0 };
  const record = { generation: "987" };
  const options = {
    ...original, approvalAccessToken, deploymentRequestToken, receiptAccessToken, neonProjectId: neonProject,
    readLease: assert.fail, readApprovals: assert.fail,
    query: assert.fail,
    connectCoordinator: coordinatorConnector(async (_, [pool, ref]) => {
      reads.leases++;
      assert.deepEqual([pool, ref], [lease.pool_name, branch]);
      return { rows: [structuredClone(lease)] };
    }),
    request: async (input, init) => {
      const url = new URL(input);
      if (init.headers?.Authorization === "Bearer " + receiptAccessToken) {
        assert.equal(url.host, "storage.googleapis.com");
        assert.equal(init.method, "GET");
        assert.equal(url.pathname, root + "/o");
        assert.match(url.searchParams.get("prefix"), /^preview-drain(s|-confirmations)\/v1\//);
        return Response.json({});
      }
      if (init.headers?.Authorization === "Bearer " + deploymentRequestToken) {
        assert.equal(url.host, "storage.googleapis.com");
        assert.equal(init.method, "GET");
        if (url.pathname === root) return Response.json({ name: bucket, projectNumber: "759037106024" });
        assert.equal(url.pathname, root + "/o");
        assert.match(url.searchParams.get("prefix"), /^preview-deployment-(requests|confirmations)\/v1\//);
        return Response.json({});
      }
      if (init.headers?.Authorization !== "Bearer " + approvalAccessToken) {
        return original.request(input, init);
      }
      assert.equal(url.host, "storage.googleapis.com");
      assert.equal(init.method, "GET");
      if (url.pathname === root) return Response.json({ name: bucket, projectNumber: "759037106024" });
      assert.equal(url.pathname, root + "/o/" + encodeURIComponent(name));
      const { generation } = record;
      if (!url.searchParams.has("alt")) return Response.json({ name, bucket, generation });
      assert.equal(url.searchParams.get("ifGenerationMatch"), generation);
      reads.approvals++;
      return Response.json({
        schema: "workspace-preview-approvals/v1", repository_id: String(repositoryId),
        approvals: suite.approvals.map((entry) => ({
          ...entry, repository_id: String(entry.repository_id), pr_number: String(entry.pr_number),
        })),
      }, { headers: { "x-goog-generation": generation } });
    },
  };
  return { options, lease, reads, record };
};

export const rollout = (suite, candidate, onPolicy = () => {}) => {
  const { options, lease, reads, record: approvalRecord } = protectedRun(suite, candidate);
  const request = options.request;
  let policies = 0;
  options.request = async (input, init) => {
    const url = new URL(input);
    if (url.pathname.includes("/workloadIdentityPools/")) return suite.federation.request(input, init);
    if (url.hostname !== "artifactregistry.googleapis.com") return request(input, init);
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, "Bearer " + options.sandboxAccessToken);
    const policy = immutableRepository(candidate.requested.environment);
    if (url.pathname === "/v1/" + policy.name + "/dockerImages" ||
        url.pathname === "/v1/" + policy.name + "/packages/backend/tags") return request(input, init);
    assert.equal(url.pathname, "/v1/" + policy.name);
    onPolicy(++policies, policy, lease);
    return Response.json(policy);
  };
  return { options, reads, lease, approvalRecord, plan: () => createPreviewBuildController(options).planRollout() };
};

const initialEnvironment = (suite, candidate, metadata, onStage) => {
  const { options, lease, reads, approvalRecord } = rollout(suite, candidate);
  const desired = candidate.requested.environment;
  const calls = [];
  let stages = 0;
  let records = 0;
  const request = options.request;
  options.request = (input, init) => {
    const url = new URL(input);
    if (registryStateRead(url)) return request(input, init);
    const prefix = url.searchParams.get("prefix");
    const collection = url.searchParams.get("fields")?.split("(")[0];
    // The record stack shares the bucket and stage. `metadata.recordStage`
    // answers its listings by index; an absent answer is an empty folder.
    if (url.host === "storage.googleapis.com" && prefix === previewRecordStack + "/" + desired.environment_id + "/") {
      calls.push("record");
      return Response.json(metadata.recordStage?.(++records, { lease, candidate }) ?? {});
    }
    if (url.host === "storage.googleapis.com" && prefix?.endsWith("/")) {
      assert.equal(prefix, desired.resources.state.stack + "/" + desired.environment_id + "/");
      calls.push("stage");
      return Response.json(onStage(++stages, { lease, candidate }) ?? {});
    }
    if (url.href === projectPolicyUrl) {
      calls.push("grants");
      if (metadata.grants !== undefined) return projectPolicyResponse(init, metadata.grants);
      return request(input, init);
    }
    if (["accounts", "secrets", "services", "revisions"].includes(collection)) {
      assert.equal(init.method, "GET");
      calls.push(collection);
      return Response.json(metadata[collection] ?? {});
    }
    return request(input, init);
  };
  return { controller: createPreviewBuildController(options), desired, calls, reads, options, lease, approvalRecord, candidate };
};

export const firstRollout = (suite, pr, metadata = {}, onStage = () => {}) => {
  const candidate = suite.add(pr, sha("a"), null);
  suite.publish(candidate);
  return initialEnvironment(suite, candidate, metadata, onStage);
};

export const beforeRepository = (suite, pr, metadata = {}, onRead = () => {}) => {
  const candidate = suite.add(pr, sha("a"), null);
  const initial = initialEnvironment(suite, candidate, metadata, () => metadata.stage);
  const { options, desired } = initial;
  suite.registryState.objects.delete(registryKey(desired));
  const request = options.request;
  const reads = [];
  options.request = async (input, init) => {
    const url = new URL(input);
    reads.push([url.host, url.pathname, init.method ?? "GET"]);
    const reply = onRead(url, init, initial);
    if (reply) return reply;
    if (url.host !== "artifactregistry.googleapis.com") return request(input, init);
    assert.equal(url.pathname, "/v1/" + immutableRepository(desired).name);
    return missingResources(url);
  };
  return { ...initial, controller: createPreviewBuildController(options), requests: reads };
};

export const concurrentPreviews = (onVersion = () => {}, updating = false, heads = [sha("a"), sha("b")]) => {
  const suite = setup();
  const services = cloudRunSandbox();
  const queues = queueSandbox();
  const serve = (desired, overrides) => {
    const deployed = services.putAll(desired, overrides);
    const pr = Number(desired.resources.pr_number);
    for (const { revision } of Object.values(deployed)) {
      const env = revision.containers[0].env;
      env.find(item => item.name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = writerFingerprint(pr);
    }
    const serviceRows = Object.fromEntries(Object.entries(deployed).map(([role, deployment]) => [
      role, putServiceRow(queues, desired, previewServiceLogicalIds[role], deployment, {
        serviceId: desired.resources.services[role], location: desired.resources.region, invokerIamDisabled: false,
      }),
    ]));
    const invokers = putServiceGrants(queues, desired);
    for (const { policy } of Object.values(deployed)) policy.etag = "AQI=";
    const frontend = deployFrontendGrant(queues, desired, overrides.deployment);
    return { deployed, serviceRows, invokers, frontend };
  };
  const runs = [1, 2].map((pr) => {
    const candidate = suite.add(pr, heads[pr - 1], null);
    const desired = candidate.requested.environment;
    const digest = suite.publish(candidate);
    const prior = updating && pr === 1;
    const serving = prior ? desiredPreviewEnvironment({
      repository_id: repositoryId, pr_number: pr, head_ref: desired.branch.head_ref, head_sha: sha("c"),
    }) : desired;
    const { deployed, serviceRows, invokers, frontend } = serve(serving, {
      digest: prior ? suite.publish({ requested: { environment: serving } }) : digest,
      deployment: prior ? "dpl_previous" : suite.approvals[pr - 1].vercel_deployment_id,
    });
    const { accounts, secret, foundation, accessPolicy, settings, settingsPolicy } = deployFoundationResources(queues, desired);
    // A serving preview publishes to every queue through direct enqueue grants.
    const queueGrants = deployQueueGrants(queues, desired);
    const accountReads = [];
    const { options, lease } = rollout(suite, candidate);
    const metadata = {
      createTime: "2026-12-01T04:05:06.123456Z", state: "ENABLED", etag: '"synthetic-etag"',
      replicationStatus: { userManaged: { replicas: [{ location: desired.resources.region }] } },
    };
    const settingsVersion = {
      ...structuredClone(metadata), name: settings.live.name + "/versions/1",
      clientSpecifiedPayloadChecksum: true, etag: '"settings-version"',
    };
    const settingsPath = "/v1/projects/" + desired.resources.project + "/secrets/" + desired.environment_id + "-settings";
    const policyReads = [];
    const versionReads = [];
    const original = options.request;
    options.request = (input, init) => {
      const url = new URL(input);
      const auth = init?.headers?.Authorization;
      if (auth === "Bearer " + options.deploymentRequestToken || auth === "Bearer " + options.receiptAccessToken ||
          registryStateRead(url) || url.pathname.includes("/workloadIdentityPools/")) return original(input, init);
      if (url.host === "iam.googleapis.com" && init.method === "GET") {
        const name = decodeURIComponent(url.pathname.slice("/v1/".length));
        accountReads.push(name);
        return Response.json(accounts.get(name)?.live ?? {});
      }
      if (url.host === "secretmanager.googleapis.com") {
        if (url.pathname === "/v1/" + settings.live.name) return Response.json(settings.live);
        if (url.pathname === settingsPath + ":getIamPolicy") return Response.json(settingsPolicy);
        if (url.pathname === settingsPath + "/versions") return Response.json({ versions: [settingsVersion] });
        if (url.pathname === settingsPath + "/versions/1") return Response.json(settingsVersion);
        if (url.pathname === `/v1/${secret.live.name}`) {
          secret.reads.push([init?.method, url.href]);
          return Response.json(secret.live);
        }
        if (url.pathname.endsWith(":getIamPolicy")) {
          policyReads.push([init?.method ?? "GET", url.href]);
          return Response.json(accessPolicy);
        }
        versionReads.push([init?.method ?? "GET", url.href]);
        onVersion(pr, versionReads.length, lease);
        const name = url.pathname.slice("/v1/".length);
        return Response.json({ name, ...metadata });
      }
      if (url.host === "run.googleapis.com") return services.request(input, init);
      if (url.host === "cloudtasks.googleapis.com" || url.host === "iam.googleapis.com" ||
          (url.host === "storage.googleapis.com" &&
           (url.searchParams.has("prefix") || url.searchParams.has("generation")))) {
        return queues.request(input, init);
      }
      return original(input, init);
    };
    return { desired, deployed, serviceRows, invokers, frontend, digest, foundation, queueGrants, accounts, accountReads, secret, settings, settingsPolicy, settingsVersion, metadata, versionReads, accessPolicy, policyReads, options, lease, candidate, controller: createPreviewBuildController(options) };
  });
  const plans = () => Promise.all(runs.map(({ controller }) => controller.planRollout()));
  return { suite, services, queues, runs, plans, serve };
};
