import { discoverPreviewBranch } from "./discover-neon.mjs";
import { putServiceRow, sandbox as cloudRunSandbox } from "./cloud-run.test-utils.mjs";
import { accountFor, rowFor as accountRowFor } from "./account.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { previewAccountStateKey } from "./account-inventory.mjs";
import { queueName, sandbox as queueSandbox } from "./queue.test-utils.mjs";
import { coordinatorConnector } from "./coordinator.test-utils.mjs";
import { previewApprovalProposal } from "./approval-proposal.mjs";
import { prepareDiscoveredApproval, preparePreviewApproval, recordPreparedApproval, recordPreviewApproval } from "./approval-controller.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { existsSync, readFileSync } from "node:fs";
import { uploadFixture } from "./upload.test-utils.mjs";
import { publishPreviewBuild } from "./build-publication.mjs";
import { isolatedBuildInputs } from "./build-inputs.mjs";
import { claimPreviewBuild, releasePreviewBuild, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import { digestOf, image, labelsFor, registry } from "./registry.test-utils.mjs";
import { previewDatabaseEndpoint } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment, previewAccountLogicalIds, previewServiceLogicalIds, previewEnvironmentQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import {
  describePreviewRequest,
  revalidatePreviewRequest,
} from "../workspace-e2e-flows/preview-request.mjs";
import { currentBuildApproval, previewProviderInventory } from "./provider-inventory.mjs";

// A synthetic GitHub, Vercel and Neon. Every value is a stub; nothing here
// reaches a real provider.
const repositoryId = 1015951989;
const ownerId = 361691508;
const repository = "Deskohub/deskohub-site";
const projectId = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const teamId = "team_MgMQ4MEWijWnYa1R48C2JU5e";
const neonProject = "integration-project";
const deploymentEnvironment = "Preview – deskohub-workspace-site";
const credentials = {
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation-id",
  NEON_API_KEY: "stub-neon-key",
};
const mintedToken = "stub-minted-token";
const liveEnv = {
  GITHUB_REPOSITORY: repository,
  GITHUB_REPOSITORY_ID: String(repositoryId),
  GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
};
const sha = (char) => char.repeat(40);
const roles = ["api", "tasks-worker", "scheduler-worker"];
const repo = { full_name: repository, id: repositoryId, owner: { id: ownerId } };

const emptyWorld = () => ({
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

const openPr = (world, number, headSha, headRef = `feat/pr-${number}`) => {
  world.prs.set(number, {
    number,
    state: "open",
    draft: false,
    user: { login: "developer" },
    head: { ref: headRef, sha: headSha, repo },
    base: { ref: "main", repo },
    body: "## E2E flows\n- admin\n",
    labels: [],
  });
};

const writerFingerprint = (pr) =>
  previewDatabaseEndpoint(`postgresql://ep-pr-${pr}.eu-central-1.aws.neon.tech/neondb`);

const host = (number, headSha) =>
  `workspace-pr${number}-${headSha.slice(0, 6)}.vercel.app`;

/** What Vercel's Git integration and the Neon integration record for a head. */
const integrationReady = (world, number, headSha, headRef = `feat/pr-${number}`) => {
  const deploymentId = `dpl_${number}x${headSha.slice(0, 6)}`;
  const url = host(number, headSha);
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
const providers = (world, calls = []) => async (input, options = {}) => {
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

const read = (world) => (env) => {
  const pr = world.prs.get(Number(env.PR_NUMBER));
  return pr ? describePreviewRequest(pr, env) : { ok: false, reason: "pr-unreadable" };
};

/** The request a resolver accepted from the live PR at that moment. */
const accept = (world, number) => {
  const described = read(world)({ ...liveEnv, PR_NUMBER: String(number) });
  assert.equal(described.ok, true);
  return {
    ...described.request,
    environment: desiredPreviewEnvironment(described.request),
  };
};

/** Rereads the live PR and plans, as an approved stage would. */
const reconcile = (world, requested, inventory) =>
  planPreviewEnvironment({
    requested,
    live: revalidatePreviewRequest(liveEnv, requested, read(world)),
    inventory,
  });

const inventoryOf = (world, approvals, calls = [], extra = {}) =>
  previewProviderInventory({
    approvals,
    credentials: { ...credentials, ...extra },
    request: providers(world, calls),
  });

const forbidden = [
  ...Object.values(credentials),
  mintedToken,
  "vercel.app",
  "neon.tech",
  "https://",
];
const assertNothingSensitive = (value) => {
  const text = JSON.stringify(value);
  for (const secret of forbidden) assert.ok(!text.includes(secret), secret);
};

const notInventoried = [
  { component: "image", reason: "not-inventoried" },
  { component: "builds", reason: "not-inventoried" },
  ...roles.map((component) => ({ component, reason: "not-inventoried" })),
  ...Object.keys(previewEnvironmentQueueTopics).map((topic) => ({
    component: `queue:${topic}`,
    reason: "not-inventoried",
  })),
];

const unknownOf = (result, component) =>
  result.unknown?.find((entry) => entry.component === component)?.reason;

describe("verified integrations", () => {
  test("verifies the approved deployment and branch and leaves GCP and builds unknown", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const calls = [];
    const inventory = inventoryOf(world, [approval], calls);
    const requested = accept(world, 1);

    const observed = await inventory.observe(requested.environment);
    assert.deepEqual(observed.frontend, {
      state: "present",
      value: {
        deployment_id: approval.vercel_deployment_id,
        git_ref: "feat/pr-1",
        commit_sha: sha("a"),
        ready: true,
      },
    });
    assert.deepEqual(observed.database, {
      state: "present",
      value: {
        branch_id: "br-pr-1",
        database_endpoint: writerFingerprint(1),
        branch_name: "preview/feat/pr-1",
        integration_owned: true,
      },
    });
    // The only write is the Vercel OAuth exchange.
    assert.deepEqual(
      calls.filter((call) => !call.startsWith("GET ")),
      ["POST api.vercel.com/v2/oauth/access_token"]
    );

    // No GCP or build inventory: the plan refuses rather than build or reuse.
    const result = await reconcile(world, requested, inventory);
    assert.equal(result.action, "refuse");
    assert.equal(result.reason, "evidence-unknown");
    assert.equal(result.requires_approval, false);
    assert.deepEqual(result.unknown, notInventoried);
    assertNothingSensitive(observed);
    assertNothingSensitive(result);
  });

  test("never reports absence, even when nothing exists", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const requested = accept(world, 1);
    const approval = {
      repository_id: repositoryId,
      pr_number: 1,
      head_sha: sha("a"),
      head_ref: "feat/pr-1",
      vercel_deployment_id: "dpl_missing",
      neon_project_id: neonProject,
      neon_branch_id: "br-missing",
    };
    const observed = await inventoryOf(world, [approval]).observe(
      requested.environment
    );
    assert.deepEqual(observed.frontend, { state: "unknown", reason: "vercel-unverified" });
    assert.deepEqual(observed.database, { state: "unknown", reason: "neon-unverified" });
    const entries = [
      observed.frontend,
      observed.database,
      observed.image,
      observed.builds,
      ...Object.values(observed.services),
      ...Object.values(observed.queues),
    ];
    assert.ok(entries.every((entry) => entry.state !== "absent"));
    assert.deepEqual(Object.keys(observed.services), roles);
    assert.deepEqual(Object.keys(observed.queues), Object.keys(previewEnvironmentQueueTopics));
  });
});

describe("approval binding", () => {
  test("ignores the global pilot variables and reads only the approved IDs", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const pilot = integrationReady(world, 1, sha("a"));
    const pilotEnv = {
      PILOT_PR_NUMBER: "1",
      APPROVED_NEON_BRANCH_ID: pilot.neon_branch_id,
      NEON_PROJECT_ID: neonProject,
      VERCEL_DEPLOYMENT_ID: pilot.vercel_deployment_id,
      GIT_REF: "feat/pr-1",
    };
    const requested = accept(world, 1);

    const calls = [];
    const without = await inventoryOf(world, [], calls, pilotEnv).observe(
      requested.environment
    );
    assert.equal(without.frontend.reason, "no-approval");
    assert.equal(without.database.reason, "no-approval");
    assert.deepEqual(calls, []);

    // A different approved project is the one Neon is asked about.
    world.branches.set("br-other-project", {
      ...world.branches.get("br-pr-1"),
      id: "br-other-project",
      project_id: "approved-project",
    });
    world.endpoints.set("br-other-project", [
      {
        ...world.endpoints.get("br-pr-1")[0],
        branch_id: "br-other-project",
        project_id: "approved-project",
      },
    ]);
    const approved = {
      ...pilot,
      neon_project_id: "approved-project",
      neon_branch_id: "br-other-project",
    };
    const observed = await inventoryOf(world, [approved], calls, pilotEnv).observe(
      requested.environment
    );
    assert.equal(observed.database.value.branch_id, "br-other-project");
    assert.ok(
      calls
        .filter((call) => call.includes("neon.tech"))
        .every((call) => call.includes("/projects/approved-project/branches/br-other-project"))
    );
  });

  for (const [name, approvals, reason] of [
    [
      "a deployment shared with another PR",
      (own, other) => [own, { ...other, vercel_deployment_id: own.vercel_deployment_id }],
      "approval-ambiguous",
    ],
    [
      "a branch shared with another PR",
      (own, other) => [own, { ...other, neon_branch_id: own.neon_branch_id }],
      "approval-ambiguous",
    ],
    [
      "a malformed branch ID",
      (own) => [{ ...own, neon_branch_id: "not-a-branch" }],
      "approval-invalid",
    ],
    ["no approval of the PR", (own, other) => [other], "no-approval"],
    [
      "two approvals of the PR",
      (own, other) => [
        own,
        { ...own, vercel_deployment_id: "dpl_second", neon_branch_id: "br-second" },
        other,
      ],
      "approval-ambiguous",
    ],
    [
      "an approval of an older head",
      (own, other) => [{ ...own, head_sha: sha("9") }, other],
      "approval-stale",
    ],
    [
      "an approval of another head ref",
      (own, other) => [{ ...own, head_ref: "feat/renamed" }, other],
      "approval-stale",
    ],
    [
      "an approval of another repository",
      (own, other) => [{ ...own, repository_id: 7 }, other],
      "no-approval",
    ],
    [
      "a malformed approval anywhere in the set",
      (own, other) => [own, { ...other, pr_number: [2] }],
      "approval-invalid",
    ],
    ["an approval set that is not a list", (own) => own, "approval-invalid"],
  ]) {
    test(`refuses ${name} without asking a provider`, async () => {
      const world = emptyWorld();
      openPr(world, 1, sha("a"));
      openPr(world, 2, sha("b"));
      const own = integrationReady(world, 1, sha("a"));
      const other = integrationReady(world, 2, sha("b"));
      const calls = [];
      const result = await reconcile(
        world,
        accept(world, 1),
        inventoryOf(world, approvals(own, other), calls)
      );
      assert.equal(result.action, "refuse");
      assert.equal(unknownOf(result, "frontend"), reason);
      assert.equal(unknownOf(result, "database"), reason);
      assert.deepEqual(calls, []);
    });
  }

  test("keeps the approvals it was given", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const approvals = [approval];
    const inventory = inventoryOf(world, approvals);
    approvals.push({ ...approval });
    approval.neon_branch_id = "br-other";
    const observed = await inventory.observe(accept(world, 1).environment);
    assert.equal(observed.frontend.state, "present");
    assert.equal(observed.database.value.branch_id, "br-pr-1");
  });

  test("answers nothing for an incoherent desired environment", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const desired = accept(world, 1).environment;
    const calls = [];
    const inventory = inventoryOf(world, [approval], calls);
    for (const corrupt of [
      undefined,
      { ...desired, branch: { ...desired.branch, neon_branch_name: "preview/other" } },
      { ...desired, branch: { ...desired.branch, vercel_git_branch: "other" } },
      { ...desired, version: { ...desired.version, head_sha: "a" } },
      { ...desired, resources: { ...desired.resources, repository_id: 7 } },
      { ...desired, resources: { ...desired.resources, pr_number: ["1"] } },
    ]) {
      const observed = await inventory.observe(corrupt);
      assert.equal(observed.frontend.reason, "desired-invalid");
      assert.equal(observed.database.reason, "desired-invalid");
    }
    assert.deepEqual(calls, []);
  });
});

describe("provider evidence", () => {
  for (const [name, change, component] of [
    [
      "another PR's deployment",
      (world, approval, other) => ({ ...approval, vercel_deployment_id: other.vercel_deployment_id }),
      "frontend",
    ],
    [
      "a deployment still building",
      (world, approval) => {
        world.deployments.get(approval.vercel_deployment_id).readyState = "BUILDING";
      },
      "frontend",
    ],
    [
      "a public deployment",
      (world, approval) => {
        world.deployments.get(approval.vercel_deployment_id).public = true;
      },
      "frontend",
    ],
    [
      "a production deployment",
      (world, approval) => {
        world.deployments.get(approval.vercel_deployment_id).target = "production";
      },
      "frontend",
    ],
    [
      "a branch-alias URL",
      (world, approval) => {
        world.deployments.get(approval.vercel_deployment_id).url =
          "workspace-git-feat-pr-1.vercel.app";
      },
      "frontend",
    ],
    [
      "an unprotected Vercel project",
      (world) => {
        world.project.ssoProtection = null;
      },
      "frontend",
    ],
    [
      "a superseded GitHub deployment record",
      (world) => {
        const [status] = world.statuses.get(1000);
        world.statuses.set(1000, [
          status,
          { ...status, id: status.id + 1, state: "inactive" },
        ]);
      },
      "frontend",
    ],
    [
      "no GitHub deployment record",
      (world) => {
        world.githubDeployments.length = 0;
      },
      "frontend",
    ],
    [
      "another PR's Neon branch",
      (world, approval, other) => ({ ...approval, neon_branch_id: other.neon_branch_id }),
      "database",
    ],
    [
      "an unapproved Neon project",
      (world, approval) => ({ ...approval, neon_project_id: "other-project" }),
      "database",
    ],
    [
      "a primary Neon branch",
      (world, approval) => {
        world.branches.get(approval.neon_branch_id).primary = true;
      },
      "database",
    ],
    [
      "a default Neon branch",
      (world, approval) => {
        world.branches.get(approval.neon_branch_id).default = true;
      },
      "database",
    ],
    [
      "a Neon branch with another name",
      (world, approval) => {
        world.branches.get(approval.neon_branch_id).name = "preview/feat/pr-2";
      },
      "database",
    ],
    [
      "an empty DNS label in the Neon writer host",
      (world, approval) => {
        world.endpoints.get(approval.neon_branch_id)[0].host = "ep-pr-1.eu..aws.neon.tech";
      },
      "database",
    ],
    [
      "two writers on the Neon branch",
      (world, approval) => {
        const [writer] = world.endpoints.get(approval.neon_branch_id);
        world.endpoints.set(approval.neon_branch_id, [writer, { ...writer, id: "ep-second" }]);
      },
      "database",
    ],
    [
      "no writer on the Neon branch",
      (world, approval) => {
        world.endpoints.set(approval.neon_branch_id, []);
      },
      "database",
    ],
  ]) {
    test(`refuses ${name}`, async () => {
      const world = emptyWorld();
      openPr(world, 1, sha("a"));
      openPr(world, 2, sha("b"));
      const own = integrationReady(world, 1, sha("a"));
      const other = integrationReady(world, 2, sha("b"));
      const approval = change(world, own, other) ?? own;
      const result = await reconcile(
        world,
        accept(world, 1),
        inventoryOf(world, [approval])
      );
      assert.equal(result.action, "refuse");
      assert.equal(result.reason, "evidence-unknown");
      assert.equal(
        unknownOf(result, component),
        component === "frontend" ? "vercel-unverified" : "neon-unverified"
      );
      const healthy = component === "frontend" ? "database" : "frontend";
      assert.equal(unknownOf(result, healthy), undefined);
      assertNothingSensitive(result);
    });
  }

  test("treats unreadable providers as unknown without echoing them", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const requested = accept(world, 1);
    const leak = `${credentials.NEON_API_KEY} https://${host(1, sha("a"))}`;
    for (const failing of [
      () => {
        throw new Error(leak);
      },
      () => new Response(leak, { status: 500 }),
      () => new Response(leak),
    ]) {
      const result = await reconcile(
        world,
        requested,
        previewProviderInventory({
          approvals: [approval],
          credentials,
          request: failing,
        })
      );
      assert.equal(result.action, "refuse");
      assert.equal(unknownOf(result, "frontend"), "vercel-unverified");
      assert.equal(unknownOf(result, "database"), "neon-unverified");
      assertNothingSensitive(result);
    }
  });

  test("refuses without any credential, before reaching a provider", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const calls = [];
    const observed = await previewProviderInventory({
      approvals: [approval],
      credentials: {},
      request: providers(world, calls),
    }).observe(accept(world, 1).environment);
    assert.equal(observed.frontend.reason, "vercel-unverified");
    assert.equal(observed.database.reason, "neon-unverified");
    assert.deepEqual(calls, []);
  });
});

describe("live demand and concurrent PRs", () => {
  test("stops a stale request before reading any provider", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const requested = accept(world, 1);
    openPr(world, 1, sha("b"));
    const calls = [];
    const result = await reconcile(world, requested, inventoryOf(world, [approval], calls));
    assert.equal(result.action, "stop");
    assert.equal(result.reason, "head-moved");
    assert.deepEqual(calls, []);

    const current = accept(world, 1);
    world.prs.get(1).state = "closed";
    const closed = await reconcile(world, current, inventoryOf(world, [approval], calls));
    assert.equal(closed.action, "stop");
    assert.equal(closed.reason, "pr-closed");
    assert.deepEqual(calls, []);
  });

  test("checks each PR's own resources concurrently and updates only the pushed one", async () => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    openPr(world, 2, sha("b"));
    const approvals = [
      integrationReady(world, 1, sha("a")),
      integrationReady(world, 2, sha("b")),
    ];
    const calls = { 1: [], 2: [] };
    const plans = await Promise.all(
      [1, 2].map((number) =>
        reconcile(world, accept(world, number), inventoryOf(world, approvals, calls[number]))
      )
    );
    for (const [index, result] of plans.entries()) {
      const number = index + 1;
      assert.equal(result.environment_id, desiredPreviewEnvironment(accept(world, number)).environment_id);
      assert.deepEqual(result.unknown, notInventoried);
      const otherNumber = number === 1 ? 2 : 1;
      const others = [
        approvals[otherNumber - 1].vercel_deployment_id,
        approvals[otherNumber - 1].neon_branch_id,
        host(otherNumber, otherNumber === 1 ? sha("a") : sha("b")),
      ];
      assert.ok(calls[number].length > 0);
      assert.ok(calls[number].every((call) => others.every((id) => !call.includes(id))));
    }

    // A push to PR 1 only: its approval no longer binds the head.
    openPr(world, 1, sha("c"));
    integrationReady(world, 1, sha("c"));
    calls[1].length = 0;
    calls[2].length = 0;
    const [pushed, untouched] = await Promise.all([
      reconcile(world, accept(world, 1), inventoryOf(world, approvals, calls[1])),
      reconcile(world, accept(world, 2), inventoryOf(world, approvals, calls[2])),
    ]);
    assert.equal(unknownOf(pushed, "frontend"), "approval-stale");
    assert.equal(unknownOf(pushed, "database"), "approval-stale");
    assert.deepEqual(calls[1], []);
    assert.deepEqual(untouched.unknown, notInventoried);
  });
});

const missingResources = (url) => {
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

describe("sandbox inventory after integration verification", () => {
  const setup = (sandboxResponse, approved = true) => {
    const world = emptyWorld();
    openPr(world, 1, sha("a"));
    const approval = integrationReady(world, 1, sha("a"));
    const requested = accept(world, 1);
    const calls = [];
    const sandbox = [];
    const integrations = providers(world, calls);
    const sandboxAccessToken = "synthetic-sandbox-only";
    const inventory = previewProviderInventory({
      approvals: approved ? [approval] : [],
      credentials,
      sandboxAccessToken,
      request: async (input, options) => {
        const url = new URL(input);
        if (["api.vercel.com", "console.neon.tech", "api.github.com"].includes(url.host)) {
          return integrations(input, options);
        }
        sandbox.push({
          host: url.host,
          path: url.pathname,
          method: options?.method ?? "GET",
          redirect: options?.redirect,
        });
        if (sandboxResponse) return sandboxResponse(url);
        throw new Error(sandboxAccessToken);
      },
    });
    return { world, requested, calls, sandbox, inventory, sandboxAccessToken };
  };

  test("a sandbox credential cannot replace approval for the current PR", async () => {
    const { world, requested, calls, sandbox, inventory } = setup(undefined, false);
    const plan = await reconcile(world, requested, inventory);
    assert.equal(plan.action, "refuse");
    assert.equal(unknownOf(plan, "frontend"), "no-approval");
    assert.deepEqual(calls, []);
    assert.deepEqual(sandbox, []);
    const observed = await inventory.observe(requested.environment);
    for (const topic of Object.keys(previewEnvironmentQueueTopics)) {
      assert.deepEqual(observed.queues[topic], { state: "unknown", reason: "not-inventoried" });
    }
    assert.deepEqual(sandbox, []);
  });

  test("does not read the sandbox after a failed integration or withdrawn demand", async () => {
    for (const change of ["frontend", "database", "withdraw"]) {
      const { world, requested, calls, sandbox, inventory } = setup();
      if (change === "frontend") world.deployments.clear();
      if (change === "database") world.branches.clear();
      if (change === "withdraw") world.prs.get(1).body = "## E2E flows\n- none\n";
      const plan = await reconcile(world, requested, inventory);
      assert.equal(plan.action, change === "withdraw" ? "stop" : "refuse");
      if (change === "withdraw") assert.deepEqual(calls, []);
      assert.deepEqual(sandbox, []);
    }
  });

  test("rejects foreign resource names before reading any provider", async () => {
    const { requested, inventory, calls, sandbox } = setup();
    const forged = structuredClone(requested.environment);
    forged.resources.services.api = "workspace-api-preview";
    forged.resources.image_repository = "foreign.example.invalid/backend";
    const observed = await inventory.observe(forged);
    assert.equal(observed.image.reason, "desired-invalid");
    assert.deepEqual(calls, []);
    assert.deepEqual(sandbox, []);
  });

  test("confirmed missing resources still cannot authorize a duplicate build", async () => {
    const { world, requested, inventory } = setup(missingResources);
    const observed = await inventory.observe(requested.environment);
    assert.deepEqual(observed.image, { state: "absent" });
    for (const topic of Object.keys(previewEnvironmentQueueTopics)) {
      assert.deepEqual(observed.queues[topic], { state: "absent" });
    }
    for (const role of roles) {
      assert.deepEqual(observed.services[role], { state: "absent" });
    }
    const plan = await reconcile(world, requested, inventory);
    assert.equal(plan.action, "refuse");
    assert.deepEqual(plan.unknown, [{ component: "builds", reason: "not-inventoried" }]);
  });

  test("only reads the approved sandbox and refuses when its metadata is unavailable", async () => {
    const { world, requested, inventory, sandbox, sandboxAccessToken } = setup();
    const plan = await reconcile(world, requested, inventory);
    assert.equal(plan.action, "refuse");
    assert.equal(plan.reason, "evidence-unknown");
    assert.equal(unknownOf(plan, "builds"), "not-inventoried");
    const queues = Object.keys(previewEnvironmentQueueTopics).map((topic) => `queue:${topic}`);
    for (const component of ["image", ...roles, ...queues]) {
      assert.ok(unknownOf(plan, component));
      assert.notEqual(unknownOf(plan, component), "not-inventoried");
    }
    assert.ok(!JSON.stringify(plan).includes(sandboxAccessToken));
    assertNothingSensitive(plan);
    for (const call of sandbox) {
      assert.equal(call.method, "GET");
      assert.equal(call.redirect, "error");
    }
    const { services } = requested.environment.resources;
    for (const name of Object.values(services)) {
      assert.ok(sandbox.some(({ host, path }) =>
        host === "run.googleapis.com" && path.endsWith("/services/" + name)
      ));
    }
    assert.ok(sandbox.some(({ host }) =>
      host === "europe-west1-docker.pkg.dev" || host === "artifactregistry.googleapis.com"
    ));
  });
});

describe("per-PR build ownership across sandbox reads", () => {
  const setup = () => {
    const world = emptyWorld();
    const approvals = [];
    const records = new Map();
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
    const writes = [];
    const images = {};
    const requestFor = (onImageRead) => async (input, options) => {
      const url = new URL(input);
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
      readPr: (number) => world.prs.get(Number(number)),
      readApprovals: async () => approvals,
      readLease: async () => ({
        repository, run_id: String(run.id), run_attempt: "1", preview_branch: requested.head_ref,
      }),
      request: requestFor(onImageRead),
    });
    return { world, add, inventory, controller, publish, writes, approvals };
  };

  // The approval reader gets a separate read-only identity. Never pass it
  // to the build record writer, registry or another provider.
  const protectedRun = (suite, candidate) => {
    const original = suite.controller(candidate);
    const branch = candidate.requested.head_ref;
    const lease = {
      pool_name: "dotypos-sandbox", shard_count: 3, allocated_shard: Number(candidate.requested.pr_number),
      acquired: true, repository, run_id: String(candidate.run.id), run_attempt: "1", preview_branch: branch,
    };
    const bucket = "deskohub-workspace-sandbox-preview-environments-state";
    const name = "preview-approvals/v1/1015951989.json";
    const root = "/storage/v1/b/" + bucket;
    const approvalAccessToken = "stub-approval-reader";
    const reads = { leases: 0, approvals: 0 };
    const record = { generation: "987" };
    const options = {
      ...original, approvalAccessToken, neonProjectId: neonProject,
      readLease: assert.fail, readApprovals: assert.fail,
      query: assert.fail,
      connectCoordinator: coordinatorConnector(async (_, [pool, ref]) => {
        reads.leases++;
        assert.deepEqual([pool, ref], [lease.pool_name, branch]);
        return { rows: [structuredClone(lease)] };
      }),
      request: async (input, init) => {
        const url = new URL(input);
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

  const writerFixture = () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.add(2, sha("b"), null);
    const { options, lease } = protectedRun(suite, candidate);
    const { requested, run } = candidate;
    const rows = suite.approvals.map((entry) => ({
      ...entry, repository_id: String(entry.repository_id), pr_number: String(entry.pr_number),
    }));
    const decision = {
      generation: "987", approval: rows[0],
      claim: {
        repository_id: String(repositoryId), pr_number: "1", head_sha: requested.head_sha,
        environment_id: requested.environment.environment_id, run_id: String(run.id),
        run_attempt: "1", workflow_id: options.workflowId, workflow_sha: run.head_sha,
      },
    };
    const bucket = "deskohub-workspace-sandbox-preview-environments-state";
    const name = "preview-approvals/v1/1015951989.json";
    const root = "/storage/v1/b/" + bucket;
    const store = {
      generation: "987", writes: 0, decisions: 0,
      record: { schema: "workspace-preview-approvals/v1", repository_id: String(repositoryId), approvals: [rows[1]] },
    };
    const review = {
      state: "approved", comment: previewApprovalProposal(decision).comment,
      user: { type: "User", id: 11 },
      environments: [{ name: "workspace-backend-preview", id: 33 }],
    };
    const approvalWriterToken = "stub-writer";
    const input = {
      ...options, approvalWriterToken,
      readDecision: async (id) => {
        assert.equal(id, String(run.id));
        store.decisions++;
        return decision;
      },
      request: async (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/repos/Deskohub/deskohub-site/actions/runs/501/approvals") {
          return Response.json([review]);
        }
        if (url.host !== "storage.googleapis.com") {
          assert.doesNotMatch(JSON.stringify(init), /stub-writer/);
          return options.request(input, init);
        }
        assert.equal(init.headers.Authorization, "Bearer " + approvalWriterToken);
        if (init.method === "POST") {
          store.writes++;
          assert.equal(url.pathname, "/upload" + root + "/o");
          assert.equal(url.searchParams.get("name"), name);
          assert.equal(url.searchParams.get("ifGenerationMatch"), store.generation);
          store.record = JSON.parse(init.body);
          store.generation = "988";
        } else {
          assert.equal(init.method, "GET");
          if (url.pathname === root) return Response.json({ name: bucket, projectNumber: "759037106024" });
          assert.equal(url.pathname, root + "/o/" + encodeURIComponent(name));
          if (url.searchParams.has("alt")) {
            return Response.json(store.record, { headers: { "x-goog-generation": store.generation } });
          }
        }
        return Response.json({ name, bucket, generation: store.generation });
      },
    };
    return { input, store, decision, lease, run, rows, review, world: suite.world };
  };

  const prepareFixture = (suite, candidate) => {
    const { options, lease, reads, record } = protectedRun(suite, candidate);
    const { vercel_deployment_id, neon_project_id, neon_branch_id } =
      suite.approvals.find((row) => String(row.pr_number) === String(candidate.requested.pr_number));
    const ids = { vercel_deployment_id, neon_project_id, neon_branch_id };
    const calls = [];
    const input = {
      ...options,
      readBinding: (desired) => {
        assert.deepEqual(desired, candidate.requested.environment);
        return ids;
      },
      request: async (url, init) => {
        calls.push([new URL(url), init.method ?? "GET"]);
        return options.request(url, init);
      },
    };
    return { input, ids, lease, reads, record, calls, run: candidate.run, world: suite.world };
  };

  for (const sharedHead of [false, true]) {
    test("discover each PR independently with " + (sharedHead ? "the same SHA" : "distinct SHAs"), async () => {
      const suite = setup();
      const runs = [1, 2].map((pr) => protectedRun(suite, suite.add(pr, sha(sharedHead || pr === 1 ? "a" : "b"), null)));
      const expected = suite.approvals.splice(0);
      const results = await Promise.all(runs.map(({ options }) => prepareDiscoveredApproval({
        ...options, readBinding: assert.fail, readDecision: assert.fail,
      })));
      for (const [index, result] of results.entries()) {
        assert.equal(result.state, "prepared");
        assert.deepEqual(JSON.parse(result.output).decision.approval, {
          ...expected[index], repository_id: String(repositoryId), pr_number: String(index + 1),
        });
        assert.doesNotMatch(JSON.stringify(result), /stub-|neon\.tech|vercel\.app/);
      }
      assert.deepEqual(suite.writes, []);
    });
  }

  test("a newer pending deployment blocks an already reviewed success before saving", async () => {
    const { input, world, store } = writerFixture();
    const original = world.githubDeployments[0];
    world.githubDeployments.push({ ...original, id: 7000, created_at: "2026-12-02T00:00:00Z" });
    world.statuses.set(7000, [{ ...world.statuses.get(original.id)[0], state: "pending" }]);
    assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "unauthorized" });
    assert.equal(store.writes, 0);
  });

  test("a changed deployment ID cannot inherit approval for the same SHA", async () => {
    const { input, world, store, rows } = writerFixture();
    const old = world.deployments.get(rows[0].vercel_deployment_id);
    const fresh = { ...old, id: "dpl_new", url: "workspace-new.vercel.app" };
    world.deployments.set(fresh.id, fresh);
    const original = world.githubDeployments[0];
    world.githubDeployments.push({ ...original, id: 7000, created_at: "2026-12-02T00:00:00Z" });
    world.statuses.set(7000, [{ ...world.statuses.get(original.id)[0], environment_url: "https://" + fresh.url }]);
    assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "unauthorized" });
    assert.equal(store.writes, 0);
  });

  test("discovery requires protected configuration and a live request before provider reads", async () => {
    const suite = setup();
    const { input, calls } = prepareFixture(suite, suite.add(1, sha("a"), null));
    for (const change of [
      { neonProjectId: undefined }, { neonProjectId: "../other" }, { request: undefined },
      { credentials: { ...credentials, NEON_API_KEY: "" } }, { credentials: {} },
      { env: { ...input.env, GITHUB_REF_PROTECTED: "false" } },
    ]) {
      assert.equal((await prepareDiscoveredApproval({ ...input, ...change })).state, "refused");
    }
    assert.deepEqual(calls, []);
    suite.world.prs.get(1).body = "## E2E flows\n- none\n";
    assert.equal((await prepareDiscoveredApproval(input)).reason, "request-stale");
    assert.ok(calls.every(([url]) => url.hostname === "api.github.com" && url.pathname.includes("/actions/runs/")));
  });

  test("discovery refuses redirects, oversized and invalid UTF-8 responses", async () => {
    const suite = setup();
    const { input, world } = prepareFixture(suite, suite.add(1, sha("a"), null));
    const valid = JSON.stringify(world.githubDeployments);
    const redirected = Response.json(world.githubDeployments);
    Object.defineProperty(redirected, "redirected", { value: true });
    const invalid = Buffer.concat([Buffer.from('[{"ignored":"'), Buffer.from([255]), Buffer.from('"},' + valid.slice(1))]);
    for (const reply of [
      redirected,
      new Response(" ".repeat(2 * 1024 * 1024) + valid),
      new Response(invalid),
    ]) {
      let seen = false;
      const request = (url, init) => {
        if (!seen && new URL(url).pathname.endsWith("/deployments")) {
          seen = true;
          return reply;
        }
        return input.request(url, init);
      };
      assert.equal((await prepareDiscoveredApproval({ ...input, request })).reason, "binding-invalid");
      assert.ok(seen);
    }
    assert.deepEqual(suite.writes, []);
  });

  test("discovery does not trust a reviewed Neon project over protected configuration", async () => {
    const { input, store } = writerFixture();
    const reads = [];
    const request = (url, init) => {
      if (new URL(url).host === "console.neon.tech") reads.push(new URL(url).pathname);
      return input.request(url, init);
    };
    const result = await recordPreviewApproval({ ...input, neonProjectId: "other-project", request });
    assert.equal(result.state, "refused");
    assert.ok(reads.every((path) => path.startsWith("/api/v2/projects/other-project/")));
    assert.equal(store.writes, 0);
  });

  test("a replacement Neon branch at the same name requires fresh approval", async () => {
    const { input, store, world, rows } = writerFixture();
    const id = rows[0].neon_branch_id;
    const branch = world.branches.get(id);
    world.branches.delete(id);
    world.branches.set("br-new", { ...branch, id: "br-new" });
    world.endpoints.set("br-new", [{ ...world.endpoints.get(id)[0], branch_id: "br-new" }]);
    assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "unauthorized" });
    assert.equal(store.writes, 0);
  });

  test("prepare without approval, then record only the exact human-reviewed output", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.add(2, sha("b"), null);
    const { input, reads, calls } = prepareFixture(suite, candidate);
    suite.approvals.shift();
    const prepared = await preparePreviewApproval(input);
    assert.equal(prepared.state, "prepared");
    assert.deepEqual(reads, { leases: 2, approvals: 2 });
    assert.deepEqual(suite.writes, []);
    assert.ok(calls.every(([url, method]) =>
      !url.pathname.endsWith("/approvals") && !url.pathname.includes("/environments/") &&
      (method === "GET" || (method === "POST" && url.href === "https://api.vercel.com/v2/oauth/access_token"))));
    const writer = writerFixture();
    const proposal = previewApprovalProposal(writer.decision);
    assert.equal(prepared.summary, proposal.summary);
    assert.doesNotMatch(JSON.stringify(prepared), /stub-|sandbox-stub|feat\/pr-2/);
    const save = (output) => recordPreparedApproval({ ...writer.input, output });
    assert.equal((await save(prepared.output + " ")).state, "refused");
    writer.review.comment = "approved";
    assert.equal((await save(prepared.output)).state, "refused");
    assert.equal(writer.store.writes, 0);
    writer.review.comment = proposal.comment;
    assert.equal((await save(prepared.output)).state, "approved");
    assert.equal(writer.store.decisions, 0);
    assert.equal(writer.store.writes, 1);
  });

  test("parallel proposals stay separate when only one PR loses demand", async () => {
    const suite = setup();
    const [a, b] = [1, 2].map((pr) => prepareFixture(suite, suite.add(pr, sha("a"), null)));
    a.input.readBinding = wrapSecond(a.input.readBinding, () => {
      suite.world.prs.get(1).body = "## E2E flows\n- none\n";
    });
    const [first, second] = await Promise.all([a, b].map(({ input }) => preparePreviewApproval(input)));
    assert.deepEqual(first, { state: "refused", reason: "proposal-stale" });
    assert.equal(second.state, "prepared");
    assert.equal(JSON.parse(second.output).decision.claim.pr_number, "2");
    assert.deepEqual(suite.writes, []);
  });

  for (const [scenario, change] of Object.entries({
    "lease loss": ({ lease }) => { lease.acquired = false; },
    "new head": ({ world }) => { world.prs.get(1).head.sha = sha("c"); },
    "rerun": ({ run }) => { run.run_attempt = 2; },
    "moved generation": ({ record }) => { record.generation = "988"; },
    "changed deployment": ({ ids }) => { ids.vercel_deployment_id = "dpl_other"; },
  })) {
    test("no proposal after " + scenario, async () => {
      const suite = setup();
      const fixture = prepareFixture(suite, suite.add(1, sha("a"), null));
      const { input } = fixture;
      input.readBinding = wrapSecond(input.readBinding, () => change(fixture));
      assert.deepEqual(await preparePreviewApproval(input), { state: "refused", reason: "proposal-stale" });
      assert.deepEqual(suite.writes, []);
    });
  }

  for (const [scenario, reason, change] of [
    ["no binding source", "preparation-unconfigured", ({ input }) => delete input.readBinding],
    ["no reader credential", "preparation-unconfigured", ({ input }) => delete input.approvalAccessToken],
    ["disabled mode", "controller-unverified", ({ input }) => delete input.env.WORKSPACE_PREVIEW_MODE],
    ["closed PR", "request-stale", ({ world }) => { world.prs.get(1).state = "closed"; }],
    ["invalid generation", "record-unverified", ({ record }) => { record.generation = "0"; }],
    ["extra binding keys", "binding-invalid", ({ ids }) => { ids.head_sha = sha("a"); }],
    ["shared Neon branch", "approval-conflict", ({ ids }, other) => { ids.neon_branch_id = other.neon_branch_id; }],
    ["missing writer endpoint", "binding-unverified", ({ world }) => world.endpoints.clear()],
    ["missing deployment", "binding-unverified", ({ world }) => world.deployments.clear()],
    ["unreadable binding", "proposal-unverified", ({ input }) => { input.readBinding = () => { throw Error("private"); }; }],
  ]) {
    test("preparation refuses " + scenario, async () => {
      const suite = setup();
      const fixture = prepareFixture(suite, suite.add(1, sha("a"), null));
      suite.add(2, sha("b"), null);
      change(fixture, suite.approvals[1]);
      assert.deepEqual(await preparePreviewApproval(fixture.input), { state: "refused", reason });
      assert.deepEqual(suite.writes, []);
    });
  }

  test("a protected decision adds one verified preview and preserves the other PR", async () => {
    const { input, store, rows, decision, review } = writerFixture();
    assert.deepEqual(await recordPreviewApproval(input), { state: "approved", generation: "988" });
    assert.equal(store.decisions, 2);
    assert.deepEqual(store.record.approvals.toSorted((a, b) => a.pr_number.localeCompare(b.pr_number)), rows);
    assert.equal((await recordPreviewApproval(input)).state, "refused");
    decision.generation = "988";
    assert.equal((await recordPreviewApproval(input)).reason, "approval-unverified");
    review.comment = previewApprovalProposal(decision).comment;
    assert.deepEqual(await recordPreviewApproval(input), { state: "unchanged", generation: "988" });
    assert.equal(store.writes, 1);
  });

  test("a reviewed push updates only its own approval and never starts a build", async () => {
    const { input, store, rows, world } = writerFixture();
    const previous = integrationReady(world, 1, sha("c"));
    store.record.approvals.push({ ...previous, repository_id: String(repositoryId), pr_number: "1" });
    assert.deepEqual(await recordPreviewApproval(input), { state: "approved", generation: "988" });
    assert.deepEqual(store.record.approvals, [rows[1], rows[0]]);
    assert.equal(store.writes, 1);
  });

  for (const [scenario, change] of Object.entries({
    "a generic approval": ({ review }) => { review.comment = "approved"; },
    "a missing comment": ({ review }) => { delete review.comment; },
    "a comment with trailing text": ({ review }) => { review.comment += " ok"; },
    "a review for multiple environments": ({ review }) => { review.environments.push({ name: "other", id: 44 }); },
    "a queued lease": ({ lease }) => { lease.acquired = false; },
    "an earlier head": ({ world }) => { world.prs.get(1).head.sha = sha("c"); },
    "ambiguous reviews": ({ input, review }) => {
      const request = input.request;
      input.request = (url, init) => new URL(url).pathname.endsWith("/approvals")
        ? Response.json([review, { ...review, state: "rejected" }]) : request(url, init);
    },
  })) {
    test("no decision or write for " + scenario, async () => {
      const fixture = writerFixture();
      change(fixture);
      assert.equal((await recordPreviewApproval(fixture.input)).state, "refused");
      assert.equal(fixture.store.decisions, 0);
      assert.equal(fixture.store.writes, 0);
    });
  }

  for (const field of ["run", "generation", "deployment", "branch"]) {
    test("a valid comment for a different " + field + " cannot approve this proposal", async () => {
      const { decision, review, input, store } = writerFixture();
      const other = structuredClone(decision);
      if (field === "run") other.claim.run_id = "502";
      if (field === "generation") other.generation = "986";
      if (field === "deployment") other.approval.vercel_deployment_id = "dpl_other";
      if (field === "branch") other.approval.neon_branch_id = "br-other";
      review.comment = previewApprovalProposal(other).comment;
      assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "approval-unverified" });
      assert.equal(store.decisions, 1);
      assert.equal(store.writes, 0);
    });
  }

  for (const field of ["workflow_id", "run_id", "workflow_sha"]) {
    test("even a matching review cannot substitute another " + field, async () => {
      const { decision, review, input, store } = writerFixture();
      decision.claim[field] = field === "workflow_sha" ? sha("e") : "999";
      review.comment = previewApprovalProposal(decision).comment;
      assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "decision-mismatch" });
      assert.equal(store.writes, 0);
    });
  }

  for (const field of ["comment", "reviewer", "environment"]) {
    test("the approved " + field + " must still match immediately before saving", async () => {
      const { decision, review, input, store } = writerFixture();
      const request = input.request;
      input.request = async (url, init) => {
        if (new URL(url).pathname.endsWith("/environments/workspace-backend-preview")) {
          // Either reviewer is eligible. A different valid review must still
          // invalidate the proof that was pinned before provider reads.
          return Response.json({
            ...review.environments[0],
            protection_rules: [{ type: "required_reviewers", reviewers: [11, 12].map((id) =>
              ({ type: "User", reviewer: { type: "User", id } })) }],
          });
        }
        return request(url, init);
      };
      input.readDecision = wrapSecond(input.readDecision, () => {
        if (field === "comment") review.comment = previewApprovalProposal({ ...decision, generation: "986" }).comment;
        if (field === "reviewer") review.user.id = 12;
        if (field === "environment") review.environments[0].id = 34;
      });
      assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "unauthorized" });
      assert.equal(store.decisions, 2);
      assert.equal(store.writes, 0);
    });
  }

  test("the decision reader is unreachable before environment approval", async () => {
    const { input, store } = writerFixture();
    const request = input.request;
    input.request = (url, init) => new URL(url).pathname.endsWith("/approvals")
      ? Response.json([]) : request(url, init);
    assert.deepEqual(await recordPreviewApproval(input), { state: "refused", reason: "controller-unverified" });
    assert.equal(store.decisions, 0);
    assert.equal(store.writes, 0);
  });

  for (const [change, mutate] of Object.entries({
    "missing writer": ({ input }) => delete input.approvalWriterToken,
    "missing decision reader": ({ input }) => delete input.readDecision,
    "missing coordinator": ({ input }) => delete input.connectCoordinator,
    "disabled mode": ({ input }) => delete input.env.WORKSPACE_PREVIEW_MODE,
    "foreign run": ({ decision }) => { decision.claim.run_id = "502"; },
    "foreign PR": ({ decision, rows }) => { decision.approval = rows[1]; },
    "foreign workflow": ({ decision }) => { decision.claim.workflow_id = "322"; },
    "unverified deployment": ({ world }) => world.deployments.clear(),
    "another PR’s deployment": ({ decision, rows }) => { decision.approval.vercel_deployment_id = rows[1].vercel_deployment_id; },
    "missing Neon writer": ({ world }) => world.endpoints.clear(),
    "decision withdrawn": ({ input, decision }) => {
      let reads = 0;
      input.readDecision = () => ++reads === 1 ? decision : undefined;
    },
    "reviewed generation changes": ({ input, decision }) => {
      let reads = 0;
      input.readDecision = () => ++reads === 1 ? decision : { ...decision, generation: "988" };
    },
    "late lease loss": ({ input, lease }) => {
      input.readDecision = wrapSecond(input.readDecision, () => { lease.acquired = false; });
    },
    "late push": ({ input, world }) => {
      input.readDecision = wrapSecond(input.readDecision, () => { world.prs.get(1).head.sha = sha("c"); });
    },
    "late withdrawal": ({ input, world }) => {
      input.readDecision = wrapSecond(input.readDecision, () => { world.prs.get(1).body = "## E2E flows\n- none\n"; });
    },
    "rerun": ({ input, run }) => {
      input.readDecision = wrapSecond(input.readDecision, () => { run.run_attempt = 2; });
    },
  })) {
    test("the approval writer refuses " + change + " without a write", async () => {
      const fixture = writerFixture();
      mutate(fixture);
      assert.equal((await recordPreviewApproval(fixture.input)).state, "refused");
      assert.equal(fixture.store.writes, 0);
    });
  }

  function wrapSecond(read, change) {
    let calls = 0;
    return (id) => {
      if (++calls === 2) change();
      return read(id);
    };
  }

  test("the protected controller has no fallback for missing readers or a disabled mode", async () => {
    const suite = setup();
    const { options, reads } = protectedRun(suite, suite.add(1, sha("a"), null));
    for (const key of ["connectCoordinator", "approvalAccessToken", "request", "readPr"]) {
      assert.equal(createPreviewBuildController({ ...options, [key]: undefined }), undefined);
    }
    delete options.env.WORKSPACE_PREVIEW_MODE;
    assert.equal((await createPreviewBuildController(options).claim()).state, "refused");
    assert.deepEqual(reads, { leases: 0, approvals: 0 });
    assert.deepEqual(suite.writes, []);
  });

  test("each gate reads current approvals and leases and ignores caller-supplied authority callbacks", async () => {
    const suite = setup();
    const runs = [1, 2].map((pr) => protectedRun(suite, suite.add(pr, sha("a"), null)));
    const controllers = runs.map(({ options }) => createPreviewBuildController(options));
    const claims = await Promise.all(controllers.map((controller) => controller.claim()));
    assert.deepEqual(claims.map((claim) => claim.state), ["claimed", "claimed"]);
    const verify = (index) => controllers[index].beforeBuild(claims[index].receipt);
    for (const { reads } of runs) assert.deepEqual(reads, { leases: 2, approvals: 2 });
    const handoff = (index) => ({
      state: "verified", phase: "build",
      output: `workspace-preview-pr-${index + 1}-${sha("a")}-1-${claims[index].receipt.generation}`,
    });
    assert.deepEqual(await Promise.all([verify(0), verify(1)]), [handoff(0), handoff(1)]);
    runs[0].lease.run_id = "9002";
    assert.deepEqual(await verify(0), { state: "refused", reason: "controller-unverified" });
    assert.deepEqual(await verify(1), handoff(1));
    runs[0].lease.run_id = "501";
    suite.approvals.splice(1, 1);
    assert.equal((await verify(0)).state, "verified");
    assert.equal((await verify(1)).reason, "approval-unverified");
    assert.equal((await controllers[1].publish(claims[1].receipt, {})).reason, "approval-unverified");
    assert.equal(suite.writes.length, 2);
  });

  test("a failed coordinator rollback blocks all protected writes despite a matching lease row", async () => {
    const { input, lease, store } = writerFixture();
    const query = async () => ({ rows: [lease] });
    const connectCoordinator = coordinatorConnector(query, { rollback: false });
    assert.equal((await recordPreviewApproval({ ...input, query, connectCoordinator })).state, "refused");
    assert.equal(store.decisions, 0);
    assert.equal(store.writes, 0);

    const suite = setup();
    const run = protectedRun(suite, suite.add(1, sha("a"), null));
    const lookup = async () => ({ rows: [run.lease] });
    const options = { ...run.options, query: lookup, connectCoordinator: coordinatorConnector(lookup, { rollback: false }) };
    assert.equal((await prepareDiscoveredApproval(options)).state, "refused");
    assert.equal((await createPreviewBuildController(options).claim()).state, "refused");
    assert.deepEqual(suite.writes, []);
  });

  for (const change of ["head", "lease", "approval", "demand"]) {
    test("the protected controller refuses a late change to " + change + " before claiming", async () => {
      const suite = setup();
      const { options, lease } = protectedRun(suite, suite.add(1, sha("a"), null));
      const request = options.request;
      options.request = async (input, init) => {
        if (new URL(input).hostname.endsWith("-docker.pkg.dev")) {
          if (change === "lease") lease.acquired = false;
          if (change === "approval") suite.approvals.length = 0;
          if (change === "head") suite.world.prs.get(1).head.sha = sha("b");
          if (change === "demand") suite.world.prs.get(1).body = "## E2E flows\n- none\n";
        }
        return request(input, init);
      };
      assert.deepEqual(await createPreviewBuildController(options).claim(), {
        state: "refused", reason: "unauthorized",
      });
      assert.deepEqual(suite.writes, []);
    });
  }

  const immutableRepository = () => ({
    name: "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/workspace-preview-environments",
    format: "DOCKER", mode: "STANDARD_REPOSITORY", dockerConfig: { immutableTags: true },
  });

  const rollout = (suite, candidate, onPolicy = () => {}) => {
    const { options, lease, reads } = protectedRun(suite, candidate);
    const request = options.request;
    let policies = 0;
    options.request = async (input, init) => {
      if (new URL(input).hostname !== "artifactregistry.googleapis.com") return request(input, init);
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, "Bearer " + options.sandboxAccessToken);
      const policy = immutableRepository();
      onPolicy(++policies, policy, lease);
      return Response.json(policy);
    };
    return { options, reads, lease, plan: () => createPreviewBuildController(options).planRollout() };
  };

  test("rollouts select each PR's published digest and resources from fresh reads only", async () => {
    const suite = setup();
    const runs = [1, 2].map((pr) => {
      const candidate = suite.add(pr, sha(pr === 1 ? "a" : "b"), null);
      const digest = suite.publish(candidate);
      const { options, plan, reads } = rollout(suite, candidate);
      Object.assign(options, { inventory: assert.fail, readBinding: assert.fail, image_digest: "wrong" });
      return { candidate, digest, plan, reads };
    });
    const plans = await Promise.all(runs.map(({ plan }) => plan()));
    for (const [index, plan] of plans.entries()) {
      const { candidate, digest, reads } = runs[index];
      const { resources, version } = candidate.requested.environment;
      assert.equal(plan.state, "planned", plan.reason);
      assert.equal(plan.action, "provision");
      assert.equal(plan.image, resources.image_repository + "@" + digest);
      assert.equal(plan.head_sha, version.head_sha);
      assert.equal(plan.environment_id, resources.environment_id);
      assert.equal(plan.build_generation, candidate.entry.generation);
      assert.equal(plan.deployment_id, suite.approvals[index].vercel_deployment_id);
      assert.equal(plan.database_branch_id, suite.approvals[index].neon_branch_id);
      assert.deepEqual(plan.services.map(x => x.name).sort(), Object.values(resources.services).sort());
      assert.deepEqual(plan.queues.map(x => x.name).sort(), Object.values(resources.queues).sort());
      assert.deepEqual(reads, { leases: 2, approvals: 2 });
      assert.doesNotMatch(JSON.stringify(plan), /stub-|neon\.tech|vercel\.app/);
    }
    assert.deepEqual(suite.writes, []);
  });

  const firstRollout = (suite, pr, metadata = {}, onStage = () => {}) => {
    const candidate = suite.add(pr, sha("a"), null);
    suite.publish(candidate);
    const { options, lease, reads } = rollout(suite, candidate);
    const desired = candidate.requested.environment;
    const calls = [];
    let stages = 0;
    const request = options.request;
    options.request = (input, init) => {
      const url = new URL(input);
      const prefix = url.searchParams.get("prefix");
      const collection = url.searchParams.get("fields")?.split("(")[0];
      if (url.host === "storage.googleapis.com" && prefix?.endsWith("/")) {
        assert.equal(prefix, desired.resources.state.stack + "/" + desired.environment_id + "/");
        calls.push("stage");
        return Response.json(onStage(++stages, { lease, candidate }) ?? {});
      }
      if (url.host === "cloudresourcemanager.googleapis.com") {
        assert.equal(init.method, "POST");
        assert.ok(url.pathname.endsWith(":getIamPolicy"));
        calls.push("grants");
        return Response.json(metadata.grants ?? { etag: "test" });
      }
      if (["accounts", "secrets", "services", "revisions"].includes(collection)) {
        assert.equal(init.method, "GET");
        calls.push(collection);
        return Response.json(metadata[collection] ?? {});
      }
      return request(input, init);
    };
    return { controller: createPreviewBuildController(options), desired, calls, reads };
  };

  test("initial inspection uses a fresh one-shot comparison and isolates sibling resources", async () => {
    const suite = setup();
    const metadata = {};
    const own = firstRollout(suite, 1, metadata);
    const sibling = firstRollout(suite, 2, metadata);
    const { project, service_accounts } = own.desired.resources;
    const email = service_accounts.api;
    metadata.accounts = { accounts: [{ name: `projects/${project}/serviceAccounts/${email}`, projectId: project, email }] };
    const [first, second] = await Promise.all([own.controller.planRollout(), sibling.controller.planRollout()]);
    for (const plan of [first, second]) assert.equal(plan.action, "provision", plan.reason);
    assert.deepEqual(own.calls, []);
    const invalid = { state: "refused", reason: "rollout-unverified" };
    assert.deepEqual(await own.controller.inspectInitialProvision(structuredClone(first)), invalid);
    assert.deepEqual(await own.controller.inspectInitialProvision(second), invalid);
    second.services.length = 0;
    second.action = "reuse";
    const results = await Promise.all([
      own.controller.inspectInitialProvision(first), sibling.controller.inspectInitialProvision(second),
      sibling.controller.recheckRollout(second),
    ]);
    assert.deepEqual(results, [
      { state: "refused", reason: "preview-not-verified-empty" }, { state: "empty" }, invalid,
    ]);
    assert.deepEqual(await own.controller.prepareProbe(first), invalid);
    assert.equal(sibling.calls[0], "stage");
    assert.equal(sibling.calls.at(-1), "stage");
    assert.deepEqual(sibling.calls.slice(1, -1).sort(), ["accounts", "grants", "revisions", "secrets", "services"]);
    assert.deepEqual(sibling.reads, { leases: 6, approvals: 6 });
    assert.deepEqual(suite.writes, []);
  });

  test("initial inspection refuses leftovers or incomplete metadata without exposing them", async () => {
    for (const kind of ["secrets", "services", "revisions", "grants", "incomplete"]) {
      const suite = setup();
      const metadata = {};
      const { controller, desired } = firstRollout(suite, 1, metadata);
      const { project, region, labels, service_accounts, services } = desired.resources;
      const name = `projects/${project}/locations/${region}/services/${services.api}`;
      if (kind === "secrets") metadata.secrets = { secrets: [{ name: `projects/${project}/secrets/${desired.environment_id}-old` }] };
      if (kind === "services") metadata.services = { services: [{ name, labels }] };
      if (kind === "revisions") metadata.revisions = { revisions: [{ name: name + "/revisions/" + services.api + "-old", labels }] };
      if (kind === "grants") metadata.grants = { etag: "test", bindings: [
        { role: "roles/viewer", members: ["serviceAccount:" + service_accounts.worker] },
      ] };
      if (kind === "incomplete") metadata.accounts = { nextPageToken: "repeated" };
      const plan = await controller.planRollout();
      assert.deepEqual(await controller.inspectInitialProvision(plan),
        { state: "refused", reason: "preview-not-verified-empty" }, kind);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a stage object before or after the scans blocks first provision", async () => {
    for (const when of [1, 2]) {
      const { controller, calls } = firstRollout(setup(), 1, {}, (index) =>
        index === when ? { items: [{ name: "unexpected" }] } : undefined);
      assert.deepEqual(await controller.inspectInitialProvision(await controller.planRollout()),
        { state: "refused", reason: "stage-not-verified-empty" });
      assert.equal(calls.length, when === 1 ? 1 : 7);
    }
  });

  test("initial inspection rechecks authority and the exact build after scanning", async () => {
    for (const change of ["lease", "approval", "head", "demand", "build"]) {
      const suite = setup();
      const { controller, calls } = firstRollout(suite, 1, {}, (index, { lease, candidate }) => {
        if (index !== 2) return;
        if (change === "lease") lease.acquired = false;
        if (change === "approval") suite.approvals.length = 0;
        if (change === "head") suite.world.prs.get(1).head.sha = sha("b");
        if (change === "demand") suite.world.prs.get(1).body = "## E2E flows\n- none\n";
        if (change === "build") candidate.entry.generation = "1234";
      });
      const result = await controller.inspectInitialProvision(await controller.planRollout());
      assert.equal(calls.length, 7);
      assert.equal(result.state, "refused", change);
      if (change === "build") assert.equal(result.reason, "rollout-changed");
      assert.deepEqual(suite.writes, []);
    }
  });

  test("rollout rechecks are local to one controller, one use and a fresh observation", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const { options, reads } = rollout(suite, candidate);
    const controller = createPreviewBuildController(options);
    const prior = await controller.planRollout();
    assert.equal(prior.action, "provision");
    const expected = structuredClone(prior);
    const invalid = { state: "refused", reason: "rollout-unverified" };
    assert.deepEqual(await createPreviewBuildController(options).recheckRollout(prior), invalid);
    assert.deepEqual(await controller.recheckRollout(expected), invalid);
    assert.deepEqual(await controller.recheckRollout(undefined), invalid);
    assert.deepEqual(reads, { leases: 2, approvals: 2 });
    prior.services.length = 0;
    prior.image = "ignored";
    const [fresh, duplicate] = await Promise.all([
      controller.recheckRollout(prior), controller.recheckRollout(prior),
    ]);
    assert.deepEqual(duplicate, invalid);
    assert.deepEqual(fresh, expected);
    assert.notEqual(fresh, prior);
    assert.deepEqual(reads, { leases: 4, approvals: 4 });
    assert.deepEqual(await controller.recheckRollout(prior), invalid);
    assert.deepEqual(await controller.recheckRollout(fresh), invalid);
    assert.deepEqual(suite.writes, []);
  });

  test("probe preparation consumes even a provision plan edited to claim reuse", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const controller = createPreviewBuildController(rollout(suite, candidate).options);
    const plan = await controller.planRollout();
    plan.action = "reuse";
    assert.deepEqual(await controller.prepareProbe(plan), { state: "refused", reason: "rollout-required" });
    assert.deepEqual(await controller.recheckRollout(plan), { state: "refused", reason: "rollout-unverified" });
    assert.deepEqual(suite.writes, []);
  });

  test("an origin change with the same deployment ID invalidates a rollout comparison", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const controller = createPreviewBuildController(rollout(suite, candidate).options);
    const plan = await controller.planRollout();
    const url = "changed-preview.vercel.app";
    suite.world.deployments.get(plan.deployment_id).url = url;
    suite.world.statuses.get(1000)[0].environment_url = "https://" + url;
    assert.deepEqual(await controller.recheckRollout(plan), { state: "refused", reason: "rollout-changed" });
    assert.deepEqual(suite.writes, []);
  });

  test("a changed idle generation cannot be hidden by editing the earlier plan", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const controller = createPreviewBuildController(rollout(suite, candidate).options);
    const prior = await controller.planRollout();
    candidate.entry.generation = "978";
    prior.build_generation = candidate.entry.generation;
    assert.deepEqual(await controller.recheckRollout(prior), { state: "refused", reason: "rollout-changed" });
    assert.deepEqual(suite.writes, []);
  });

  test("a lost lease consumes the recheck even if ownership returns", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const { options, lease } = rollout(suite, candidate);
    const controller = createPreviewBuildController(options);
    const prior = await controller.planRollout();
    lease.acquired = false;
    assert.deepEqual(await controller.recheckRollout(prior), { state: "refused", reason: "controller-unverified" });
    lease.acquired = true;
    assert.deepEqual(await controller.recheckRollout(prior), { state: "refused", reason: "rollout-unverified" });
    assert.deepEqual(suite.writes, []);
  });

  test("an image must exist and its build must be released before planning a rollout", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    const { plan, options } = rollout(suite, candidate);
    assert.deepEqual(await plan(), { state: "refused", reason: "image-required" });
    const { receipt } = await createPreviewBuildController(options).claim();
    const publishedDigest = suite.publish(candidate);
    assert.deepEqual(await plan(), { state: "refused", reason: "build-in-flight" });
    await releasePreviewBuild({ ...suite.controller(candidate), receipt, publishedDigest });
    const result = await plan();
    assert.equal(result.state, "planned", result.reason);
    assert.equal(result.image_digest, publishedDigest);
    assert.equal(result.build_generation, candidate.entry.generation);
    assert.equal(suite.writes.length, 2);
  });

  for (const [change, reason, alter] of [
    ["registry", "registry-unverified", ({ policy }) => { policy.dockerConfig.immutableTags = false; }],
    ["generation", "build-changed", ({ entry }) => { entry.generation = "978"; }],
    ["lease", "checkpoint-stale", ({ lease }) => { lease.acquired = false; }],
    ["approval", "checkpoint-stale", ({ suite }) => { suite.approvals.length = 0; }],
    ["head", "checkpoint-stale", ({ pr }) => { pr.head.sha = sha("c"); }],
    ["demand", "checkpoint-stale", ({ pr }) => { pr.body = "## E2E flows\n- none\n"; }],
    ["attempt", "checkpoint-stale", ({ run }) => { run.status = "completed"; }],
  ]) {
    test("rollout refuses late drift in " + change, async () => {
      const suite = setup();
      const candidate = suite.add(1, sha("a"), null);
      suite.publish(candidate);
      const { plan } = rollout(suite, candidate, (count, policy, lease) => {
        if (count === 2) alter({ ...candidate, policy, lease, suite, pr: suite.world.prs.get(1) });
      });
      assert.deepEqual(await plan(), { state: "refused", reason });
      assert.deepEqual(suite.writes, []);
    });
  }

  test("rollout requires protected discovery, reviewer and immutable registry before image reads", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const { options } = rollout(suite, candidate, (_, policy) => { policy.dockerConfig.immutableTags = false; });
    let imageReads = 0;
    const request = async (input, init) => {
      if (new URL(input).hostname.endsWith("-docker.pkg.dev")) imageReads++;
      return options.request(input, init);
    };
    for (const [override, reason] of [
      [{ neonProjectId: undefined }, "discovery-unconfigured"],
      [{ neonProjectId: "another-project" }, "approval-unverified"],
      [{ request: (input, init) => new URL(input).pathname.endsWith("/approvals")
        ? Response.json([]) : request(input, init) }, "controller-unverified"],
      [{}, "registry-unverified"],
    ]) {
      const controller = createPreviewBuildController({ ...options, request, ...override });
      assert.deepEqual(await controller.planRollout(), { state: "refused", reason });
    }
    assert.equal(imageReads, 0);
    assert.deepEqual(suite.writes, []);
  });

  const deployDatabaseSecret = (sandbox, desired) => {
    const { state, project, region } = desired.resources;
    const logicalId = "PreviewEnvironmentDatabaseSecret";
    const key = previewStateKey(state.stage, logicalId);
    const secretId = `${desired.environment_id}-database`;
    const name = `projects/${project}/secrets/${secretId}`;
    const replication = { userManaged: { replicas: [{ location: region }] } };
    const live = {
      name, replication, createTime: "2026-11-30T00:00:00Z", etag: '"container-etag"',
      labels: {
        "alchemy-stack": state.stack.toLowerCase(), "alchemy-stage": state.stage,
        "alchemy-id": logicalId.toLowerCase(),
      },
    };
    const row = {
      kind: "resource", resourceType: "GCP.SecretManager.Secret",
      logicalId, fqn: logicalId, status: "created", bindings: [],
      props: { secretId, replication: structuredClone(replication) },
      attr: {
        ...structuredClone(live), project, secretId, labels: {}, annotations: {}, topics: [], versionAliases: {},
      },
    };
    sandbox.putObject(key, row);
    return { key, live, row, reads: [] };
  };

  const concurrentPreviews = (onVersion = () => {}, updating = false) => {
    const suite = setup();
    const services = cloudRunSandbox();
    const queues = queueSandbox();
    const runs = [1, 2].map((pr) => {
      const candidate = suite.add(pr, sha(pr === 1 ? "a" : "b"), null);
      const desired = candidate.requested.environment;
      const digest = suite.publish(candidate);
      const prior = updating && pr === 1;
      const serving = prior ? desiredPreviewEnvironment({
        repository_id: repositoryId, pr_number: pr, head_ref: desired.branch.head_ref, head_sha: sha("c"),
      }) : desired;
      const deployed = services.putAll(serving, {
        digest: prior ? suite.publish({ requested: { environment: serving } }) : digest,
        deployment: prior ? "dpl_previous" : suite.approvals[pr - 1].vercel_deployment_id,
      });
      for (const { revision } of Object.values(deployed)) {
        const env = revision.containers[0].env;
        env.find(item => item.name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = writerFingerprint(pr);
      }
      queues.deploy(desired);
      const accounts = new Map();
      for (const role of Object.keys(previewAccountLogicalIds)) {
        const index = pr * 10 + accounts.size;
        const live = accountFor(desired, role, index);
        const row = accountRowFor(desired, role, index);
        const key = previewAccountStateKey(desired.environment_id, role);
        queues.putObject(key, row);
        accounts.set(live.name, { key, row, live });
      }
      const accountReads = [];
      const serviceRows = Object.fromEntries(Object.entries(deployed).map(([role, deployment]) => [
        role, putServiceRow(queues, desired, previewServiceLogicalIds[role], deployment, {
          serviceId: desired.resources.services[role], location: desired.resources.region, invokerIamDisabled: false,
        }),
      ]));
      const secret = deployDatabaseSecret(queues, desired);
      const { options, lease } = rollout(suite, candidate);
      const metadata = {
        createTime: "2026-12-01T04:05:06.123456Z", state: "ENABLED", etag: '"synthetic-etag"',
        replicationStatus: { userManaged: { replicas: [{ location: desired.resources.region }] } },
      };
      const accessPolicy = {
        etag: "private-policy-etag",
        bindings: [{
          role: "roles/secretmanager.secretAccessor",
          members: ["api", "worker"].map(role => "serviceAccount:" + desired.resources.service_accounts[role]),
        }],
      };
      const policyReads = [];
      const versionReads = [];
      const original = options.request;
      options.request = (input, init) => {
        const url = new URL(input);
        if (url.host === "iam.googleapis.com" && init.method === "GET") {
          const name = decodeURIComponent(url.pathname.slice("/v1/".length));
          accountReads.push(name);
          return Response.json(accounts.get(name)?.live ?? {});
        }
        if (url.host === "secretmanager.googleapis.com") {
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
      return { desired, deployed, serviceRows, digest, accounts, accountReads, secret, metadata, versionReads, accessPolicy, policyReads, controller: createPreviewBuildController(options) };
    });
    const plans = () => Promise.all(runs.map(({ controller }) => controller.planRollout()));
    return { suite, services, queues, runs, plans };
  };

  test("a replaced service or rewritten row invalidates only its own preview", async () => {
    for (const change of ["recreated", "updated", "rewritten", "reconciled"]) {
      const { runs, plans, queues, suite } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      const { service } = own.deployed["tasks-worker"];
      const { key, row } = own.serviceRows["tasks-worker"];
      assert.equal(JSON.stringify(first).includes(service.uid), false);
      if (change === "updated") service.generation = service.observedGeneration = "4";
      if (change === "rewritten") queues.putObject(key, row);
      if (change === "recreated" || change === "reconciled") {
        service.uid = "37968f89-3bff-4df3-8247-4e8d766970f0";
        if (change === "reconciled") row.attr.uid = service.uid;
      }
      first.serviceIdentities = {};
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      const inconsistent = change === "recreated" || change === "updated";
      assert.deepEqual(failed, {
        state: "refused", reason: inconsistent ? "services-unverified" : "rollout-changed",
      });
      assert.equal(own.secret.reads.length, inconsistent ? 1 : 2);
      assert.equal(prepared.state, "prepared");
      assert.equal(Object.hasOwn(prepared, "serviceIdentities"), false);
      for (const { service } of Object.values(sibling.deployed)) {
        assert.equal(JSON.stringify(prepared).includes(service.uid), false);
      }
      own.deployed.api.policy.bindings = [];
      queues.calls.length = 0;
      assert.equal((await own.controller.planRollout()).action, "provision");
      for (const { key } of Object.values(own.serviceRows)) {
        assert.equal(queues.calls.some(({ url }) => decodeURIComponent(url).includes(key)), false);
      }
      assert.deepEqual(suite.writes, []);
    }
  });

  test("inspect an update from one serving head while a sibling reuses its own head", async () => {
    const { runs: [own, sibling], plans, suite } = concurrentPreviews(undefined, true);
    const [plan, other] = await plans();
    assert.equal(plan.action, "provision");
    assert.equal(other.action, "reuse");
    assert.doesNotMatch(JSON.stringify(plan), /dpl_previous|service_uid|database_version|private-policy/);
    const invalid = { state: "refused", reason: "rollout-unverified" };
    assert.deepEqual(await own.controller.inspectUpdate(structuredClone(plan)), invalid);
    assert.deepEqual(await sibling.controller.inspectUpdate(plan), invalid);
    plan.services.length = 0;
    const [result, duplicate, probe] = await Promise.all([
      own.controller.inspectUpdate(plan), own.controller.recheckRollout(plan), sibling.controller.prepareProbe(other),
    ]);
    assert.deepEqual(result, { state: "consistent" });
    assert.deepEqual(duplicate, invalid);
    assert.equal(probe.state, "prepared");
    assert.equal(own.versionReads.length, 2);
    assert.deepEqual(suite.writes, []);
  });

  test("a changed serving generation invalidates even the same public update plan", async () => {
    const { runs: [own] } = concurrentPreviews(undefined, true);
    const plan = await own.controller.planRollout();
    const api = own.deployed.api.service;
    api.generation = api.observedGeneration = "4";
    own.serviceRows.api.row.attr.generation = "4";
    assert.deepEqual(await own.controller.planRollout(), plan);
    assert.deepEqual(await own.controller.inspectUpdate(plan), { state: "refused", reason: "rollout-changed" });
    assert.equal(own.versionReads.length, 0);
  });

  for (const [name, reason, change] of [
    ["wrong previous digest", "previous-image-unverified", ({ deployed, desired }) => {
      for (const { revision } of Object.values(deployed)) {
        revision.containers[0].image = desired.resources.image_repository + "@sha256:" + "f".repeat(64);
      }
    }],
    ["unsettled previous revision", "services-unverified", (own) => { own.serviceRows.api.row.attr.latestReadyRevision = "other"; }],
    ["recreated runtime account", "accounts-unverified", (own) => { own.accounts.values().next().value.live.uniqueId = "987654321"; }],
    ["changed database policy", "database-access-unverified", (own) => { own.accessPolicy.bindings = []; }],
    ["disabled database version", "database-version-unverified", (own) => { own.metadata.state = "DISABLED"; }],
  ]) {
    test("update inspection refuses " + name, async () => {
      const { runs: [own], suite } = concurrentPreviews(undefined, true);
      change(own);
      const plan = await own.controller.planRollout();
      assert.equal(plan.action, "provision", plan.reason);
      assert.deepEqual(await own.controller.inspectUpdate(plan), { state: "refused", reason });
      assert.deepEqual(suite.writes, []);
    });
  }

  for (const [name, reason, change] of [
    ["service row", "rollout-changed", ({ serviceRows }, queues) => {
      const { key, row } = serviceRows.api;
      queues.putObject(key, row);
    }],
    ["policy etag", "rollout-changed", (own) => { own.accessPolicy.etag = "changed"; }],
    ["new tasks", "queue-draining", (own, queues) => {
      queues.tasks.set(queueName(own.desired, "workspace-cache-invalidation"), { tasks: [{}] });
    }],
    ["lost lease", "controller-unverified", (_, __, lease) => { lease.acquired = false; }],
  ]) {
    test("update inspection rechecks " + name + " without affecting a sibling", async () => {
      const { runs: [own, sibling], queues, plans } = concurrentPreviews((pr, count, lease) => {
        if (pr === 1 && count === (name === "lost lease" ? 2 : 1)) change(own, queues, lease);
      }, true);
      const [plan, other] = await plans();
      assert.deepEqual(await own.controller.inspectUpdate(plan), { state: "refused", reason });
      assert.equal((await sibling.controller.prepareProbe(other)).state, "prepared");
    });
  }

  test("a task pending only between serving identity reads stops the update before the second read", async () => {
    const { runs: [own], queues } = concurrentPreviews((pr, count) => {
      if (pr !== 1) return;
      const name = queueName(own.desired, "workspace-cache-invalidation");
      if (count === 1) queues.tasks.set(name, { tasks: [{}] });
      else queues.tasks.delete(name);
    }, true);
    const plan = await own.controller.planRollout();
    assert.deepEqual(await own.controller.inspectUpdate(plan), { state: "refused", reason: "queue-draining" });
    assert.equal(own.versionReads.length, 1);
  });

  test("reuse and partial updates cannot be presented as first provision or a full head update", async () => {
    const { runs, plans } = concurrentPreviews();
    const [own, sibling] = runs;
    own.deployed.api.policy.bindings = [];
    const initial = await plans();
    assert.equal(initial[0].services[0].change, "update");
    assert.equal(initial[1].action, "reuse");
    for (const [index, run] of [own, sibling].entries()) {
      const update = await run.controller.planRollout();
      update.action = "provision";
      assert.deepEqual(await run.controller.inspectUpdate(update),
        { state: "refused", reason: "previous-rollout-unverified" });
      initial[index].action = "provision";
      assert.deepEqual(await run.controller.inspectInitialProvision(initial[index]),
        { state: "refused", reason: "initial-provision-required" });
    }
  });

  test("reuse privately pins principal IDs and state generations across concurrent previews", async () => {
    for (const change of ["recreated", "rewritten", "reconciled"]) {
      const { runs, plans, queues, suite } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      assert.deepEqual(own.accountReads.toSorted(), [...own.accounts.keys()].sort());
      const { live, row, key } = own.accounts.values().next().value;
      assert.equal(JSON.stringify(first).includes(live.uniqueId), false);
      if (change !== "rewritten") live.uniqueId = "109999999999999999999";
      if (change === "reconciled") row.attr.uniqueId = live.uniqueId;
      if (change === "rewritten") queues.putObject(key, row);
      first.accountIdentities = {};
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      assert.deepEqual(failed, {
        state: "refused", reason: change === "recreated" ? "accounts-unverified" : "rollout-changed",
      });
      assert.equal(own.policyReads.length, change === "recreated" ? 1 : 2);
      assert.equal(prepared.state, "prepared");
      assert.equal(Object.hasOwn(prepared, "accountIdentities"), false);
      for (const { live } of sibling.accounts.values()) {
        assert.equal(JSON.stringify(prepared).includes(live.uniqueId), false);
      }
      own.deployed.api.policy.bindings = [];
      own.accountReads.length = 0;
      assert.equal((await own.controller.planRollout()).action, "provision");
      assert.deepEqual(own.accountReads, []);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("only the affected preview loses reuse when its database secret changes", async () => {
    for (const change of ["replaced", "rewritten", "etag", "created"]) {
      const { suite, runs, queues, plans } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      const { key, live, row, reads } = own.secret;
      const read = ["GET", `https://secretmanager.googleapis.com/v1/${live.name}`];
      assert.deepEqual(reads, [read]);
      assert.equal(JSON.stringify(first).includes("container-etag"), false);
      if (change === "replaced") live.createTime = "2026-11-30T12:00:00Z";
      if (change === "rewritten") queues.putObject(key, row);
      if (change === "etag") live.etag = row.attr.etag = '"changed-etag"';
      if (change === "created") live.createTime = row.attr.createTime = "2026-11-30T01:00:00Z";
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      assert.deepEqual(failed, {
        state: "refused", reason: change === "replaced" ? "database-secret-unverified" : "rollout-changed",
      });
      assert.deepEqual(reads, [read, read]);
      assert.equal(own.policyReads.length, change === "replaced" ? 1 : 2);
      assert.equal(own.versionReads.length, own.policyReads.length);
      assert.equal(prepared.state, "prepared");
      assert.equal(JSON.stringify(prepared).includes("container-etag"), false);
      own.deployed.api.policy.bindings = [];
      assert.equal((await own.controller.planRollout()).action, "provision");
      assert.equal(reads.length, 2);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a changed or foreign database grant invalidates only its own preview", async () => {
    for (const change of ["etag", "foreign", "missing"]) {
      const { suite, runs, plans } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      assert.equal(JSON.stringify(first).includes("private-policy-etag"), false);
      const members = own.accessPolicy.bindings[0].members;
      if (change === "foreign") members[1] = sibling.accessPolicy.bindings[0].members[1];
      if (change === "missing") members.pop();
      if (change === "etag") own.accessPolicy.etag = "replaced-policy";
      first.policyEtag = own.accessPolicy.etag;
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      assert.deepEqual(failed, {
        state: "refused", reason: change === "etag" ? "rollout-changed" : "database-access-unverified",
      });
      assert.equal(prepared.state, "prepared");
      assert.equal(JSON.stringify(prepared).includes("private-policy-etag"), false);
      assert.equal(own.versionReads.length, change === "etag" ? 2 : 1);
      assert.equal(sibling.versionReads.length, 2);
      for (const { desired, policyReads } of runs) {
        const name = `projects/${desired.resources.project}/secrets/${desired.environment_id}-database`;
        const read = ["GET", `https://secretmanager.googleapis.com/v1/${name}:getIamPolicy?options.requestedPolicyVersion=3`];
        assert.deepEqual(policyReads, [read, read]);
      }
      own.deployed.api.policy.bindings = [];
      assert.equal((await own.controller.planRollout()).action, "provision");
      assert.equal(own.policyReads.length, 2);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a lease lost during the version read prevents probe preparation", async () => {
    const { runs, plans } = concurrentPreviews((pr, count, lease) => {
      if (pr === 1 && count === 2) lease.acquired = false;
    });
    const initial = await plans();
    const [own, sibling] = await Promise.all(runs.map(({ controller }, i) => controller.prepareProbe(initial[i])));
    assert.deepEqual(own, { state: "refused", reason: "checkpoint-stale" });
    assert.equal(sibling.state, "prepared");
  });

  test("reuse privately pins the enabled version until the probe, independently for each PR", async () => {
    for (const change of [
      { state: "DISABLED" }, { etag: '"changed"' }, { createTime: "2026-12-02T04:05:06Z" },
    ]) {
      const { suite, runs, plans } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      assert.equal(JSON.stringify(first).includes("synthetic-etag"), false);
      Object.assign(own.metadata, change);
      first.databaseSecretIdentity = own.metadata;
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      assert.deepEqual(failed, {
        state: "refused", reason: change.state ? "database-version-unverified" : "rollout-changed",
      });
      assert.equal(prepared.state, "prepared");
      assert.equal(Object.hasOwn(prepared, "databaseSecretIdentity"), false);
      for (const { desired, versionReads } of runs) {
        const name = `projects/${desired.resources.project}/secrets/${desired.environment_id}-database/versions/4`;
        const read = ["GET", `https://secretmanager.googleapis.com/v1/${name}`];
        assert.deepEqual(versionReads, [read, read]);
      }
      own.deployed.api.policy.bindings = [];
      assert.equal((await own.controller.planRollout()).action, "provision");
      assert.equal(own.versionReads.length, 2);
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a database pin cannot change between planning and a probe, even on every role", async () => {
    const { suite, runs, plans } = concurrentPreviews();
    const [own, sibling] = runs;
    const setPin = (role, version, endpoint) => {
      const env = own.deployed[role].revision.containers[0].env;
      env.find(item => item.name === "DATABASE_URL").valueSource.secretKeyRef.version = version;
      env.find(item => item.name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = endpoint;
    };
    for (const [version, endpoint] of [["5", writerFingerprint(1)], ["5", writerFingerprint(3)]]) {
      const [first, second] = await plans();
      assert.equal(first.action, "reuse");
      assert.equal(Object.hasOwn(first, "servingDatabase"), false);
      setPin("scheduler-worker", version, endpoint);
      assert.deepEqual(await own.controller.planRollout(), { state: "refused", reason: "database-pin-unverified" });
      setPin("api", version, endpoint);
      setPin("tasks-worker", version, endpoint);
      if (endpoint !== writerFingerprint(1)) {
        // Even unanimous revisions cannot use a different writer.
        assert.deepEqual(await own.controller.planRollout(), { state: "refused", reason: "database-pin-unverified" });
        Object.assign(suite.world.endpoints.get("br-pr-1")[0], {
          id: "ep-pr-3", host: "ep-pr-3.eu-central-1.aws.neon.tech",
        });
      }
      first.servingDatabase = { version, endpoint };
      assert.deepEqual(await own.controller.prepareProbe(first), { state: "refused", reason: "rollout-changed" });
      const other = await sibling.controller.prepareProbe(second);
      assert.deepEqual(other.servingDatabase, { version: "4", endpoint: writerFingerprint(2) });
      const fresh = await own.controller.prepareProbe(await own.controller.planRollout());
      assert.deepEqual(fresh.servingDatabase, { version, endpoint });
    }
    assert.deepEqual(suite.writes, []);
  });

  test("reuse a complete preview while a sibling changes, and drain before updating", async () => {
    const { suite, services, queues, runs, plans } = concurrentPreviews();
    const initial = await plans();
    for (const [index, result] of initial.entries()) {
      assert.equal(result.action, "reuse", result.reason);
      assert.equal(result.image_digest, runs[index].digest);
      assert.equal(result.environment_id, runs[index].desired.environment_id);
      assert.deepEqual(result.services, []);
      assert.deepEqual(result.queues, []);
    }
    const originals = await plans();
    const invalid = { state: "refused", reason: "rollout-unverified" };
    assert.deepEqual(await runs[0].controller.prepareProbe(originals[1]), invalid);
    assert.deepEqual(await runs[0].controller.prepareProbe(structuredClone(originals[0])), invalid);
    await Promise.all(runs.map(async ({ controller, desired }, i) => {
      Object.assign(originals[i], { deploymentOrigin: "https://wrong.vercel.app", approval: {}, image: "wrong" });
      const [prepared, duplicate] = await Promise.all([
        controller.prepareProbe(originals[i]), controller.recheckRollout(originals[i]),
      ]);
      assert.deepEqual(duplicate, invalid);
      assert.deepEqual(prepared, {
        state: "prepared", rollout: initial[i],
        servingDatabase: { version: "4", endpoint: writerFingerprint(i + 1) },
        approval: { ...suite.approvals[i], pr_number: String(i + 1), repository_id: String(repositoryId) },
        deploymentOrigin: "https://" + host(i + 1, desired.version.head_sha),
      });
      assert.deepEqual(await controller.prepareProbe(originals[i]), invalid);
    }));
    const { desired, deployed } = runs[0];
    const grants = deployed.api.policy.bindings;
    deployed.api.policy.bindings = [];
    const rechecked = await Promise.all(runs.map(({ controller }, i) => controller.recheckRollout(initial[i])));
    assert.deepEqual(rechecked, [{ state: "refused", reason: "rollout-changed" }, initial[1]]);
    const [withoutGrant, unaffected] = await plans();
    assert.deepEqual(unaffected, initial[1]);
    assert.deepEqual(withoutGrant.services, [
      { role: "api", name: desired.resources.services.api, change: "update" },
    ]);
    deployed.api.policy.bindings = [{
      role: "roles/run.invoker",
      members: ["serviceAccount:" + runs[1].desired.resources.service_accounts["frontend-invoker"]],
    }];
    assert.deepEqual(await plans(), [{ state: "refused", reason: "evidence-unknown" }, initial[1]]);
    deployed.api.policy.bindings = grants;
    const pending = queueName(desired, "workspace-cache-invalidation");
    queues.tasks.set(pending, { tasks: [{}] });
    assert.deepEqual(await plans(), initial);
    deployed.api.revision.containers[0].image = desired.resources.image_repository + "@sha256:" + "f".repeat(64);
    assert.deepEqual(await plans(), [{ state: "refused", reason: "queue-draining" }, initial[1]]);
    queues.tasks.delete(pending);
    const [changed, sibling] = await plans();
    assert.deepEqual(sibling, initial[1]);
    assert.deepEqual(changed, {
      ...initial[0], action: "provision",
      services: [{ role: "api", name: desired.resources.services.api, change: "update" }],
    });
    queues.tasks.set(pending, { tasks: [{}] });
    assert.deepEqual(await runs[0].controller.recheckRollout(changed), {
      state: "refused", reason: "queue-draining",
    });
    assert.ok(services.calls.every(({ options }) => options.method === "GET"));
    assert.deepEqual(suite.writes, []);
  });

  test("a new writer on the approved branch invalidates provision during or after inventory", async () => {
    for (const during of [true, false]) {
      const suite = setup();
      const candidate = suite.add(1, sha("a"), null);
      suite.publish(candidate);
      const { options } = rollout(suite, candidate);
      const replace = () => Object.assign(suite.world.endpoints.get("br-pr-1")[0], {
        id: "ep-replaced", host: "ep-replaced.eu-central-1.aws.neon.tech",
      });
      const request = options.request;
      options.request = (input, init) => {
        if (during && new URL(input).pathname.endsWith("/branches")) replace();
        return request(input, init);
      };
      const controller = createPreviewBuildController(options);
      const plan = await controller.planRollout();
      if (during) {
        assert.deepEqual(plan, { state: "refused", reason: "binding-changed" });
      } else {
        assert.equal(plan.action, "provision");
        assertNothingSensitive(plan);
        assert.equal(JSON.stringify(plan).includes(writerFingerprint(1)), false);
        replace();
        assert.deepEqual(await controller.recheckRollout(plan), { state: "refused", reason: "rollout-changed" });
      }
      assert.deepEqual(suite.writes, []);
    }
  });

  test("rediscovery rejects a replacement Neon branch with the same name", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const { options } = rollout(suite, candidate);
    const { branches, endpoints } = suite.world;
    const original = options.request;
    let replaced = false;
    options.request = (input, init) => {
      const url = new URL(input);
      if (url.hostname === "console.neon.tech" && url.pathname.endsWith("/branches")) {
        const previous = suite.approvals[0].neon_branch_id;
        const id = "br-replacement";
        branches.set(id, { ...branches.get(previous), id });
        branches.delete(previous);
        endpoints.set(id, endpoints.get(previous).map(endpoint => ({ ...endpoint, branch_id: id })));
        endpoints.delete(previous);
        replaced = true;
      }
      return original(input, init);
    };
    const result = await createPreviewBuildController(options).planRollout();
    assert.equal(replaced, true);
    // The replacement is independently discoverable. Its ID is the mismatch.
    assert.equal(await discoverPreviewBranch({
      desired: candidate.requested.environment, projectId: neonProject,
      accessToken: credentials.NEON_API_KEY, request: original,
    }), "br-replacement");
    assert.deepEqual(result, { state: "refused", reason: "binding-changed" });
    assert.deepEqual(suite.writes, []);
  });

  test("a superseded deployment blocks rollout even while the approved URL still works", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    suite.publish(candidate);
    const { world } = suite;
    const original = world.githubDeployments[0];
    world.githubDeployments.push({ ...original, id: 7000, created_at: "2026-12-02T00:00:00Z" });
    world.statuses.set(7000, [{ ...world.statuses.get(original.id)[0], state: "pending" }]);
    assert.deepEqual(await rollout(suite, candidate).plan(), { state: "refused", reason: "binding-changed" });
    assert.deepEqual(suite.writes, []);
  });

  test("retries wait only for their own head or older build while an idle PR gets a conditional plan", async () => {
    const { world, add, inventory } = setup();
    const first = add(1, sha("a"), sha("a"));
    const second = add(2, sha("b"), sha("a"));
    const third = add(3, sha("c"), null);
    const source = inventory();
    const [same, stale, idle] = await Promise.all([first, second, third].map(
      ({ requested }) => reconcile(world, requested, source)
    ));
    assert.equal(same.reason, "build-in-flight");
    assert.equal(stale.reason, "stale-build-in-flight");
    assert.equal(idle.action, "provision");
    assert.equal(idle.requires_approval, true);
    assert.equal(idle.build_generation, third.entry.generation);
    assert.equal(idle.build_image, true);
    assertNothingSensitive([same, stale]);
  });

  test("ignores an apparent image miss if a writer claimed and released during inventory", async () => {
    const { world, add, inventory } = setup();
    const { requested, entry } = add(1, sha("a"), null);
    const plan = await reconcile(world, requested, inventory(() => { entry.generation = "103"; }));
    assert.equal(plan.action, "refuse");
    assert.equal(unknownOf(plan, "builds"), "build-record-changed");
  });

  test("reports an unreadable second record separately from a confirmed change", async () => {
    const { world, add, inventory } = setup();
    const { requested, entry } = add(1, sha("a"), null);
    const plan = await reconcile(world, requested, inventory(() => { entry.unavailable = true; }));
    assert.equal(plan.action, "refuse");
    assert.equal(unknownOf(plan, "builds"), "build-record-unverified");
  });

  test("refuses conflicting ownership even if the storage generation appears unchanged", async () => {
    const { world, add, inventory } = setup();
    const { requested, entry } = add(1, sha("a"), sha("a"));
    const plan = await reconcile(world, requested, inventory(() => { entry.record.owner = null; }));
    assert.equal(plan.action, "refuse");
    assert.equal(unknownOf(plan, "builds"), "build-record-changed");
  });

  test("an unreleased terminal attempt, rerun or lost record never permits another build", async () => {
    const { world, add, inventory } = setup();
    const { requested, entry, run } = add(1, sha("a"), sha("a"));
    const source = inventory();
    const reason = async () => unknownOf(await reconcile(world, requested, source), "builds");
    run.status = "completed";
    run.conclusion = "success";
    assert.equal(await reason(), "build-release-pending");
    run.run_attempt++;
    assert.equal(await reason(), "build-attempt-unverified");
    entry.record = {};
    assert.equal(await reason(), "build-record-unverified");
  });

  test("concurrent claims serialize per PR and release only the verified publication", async () => {
    const { add, controller, writes, publish } = setup();
    const first = add(1, sha("a"), null);
    const second = add(2, sha("b"), null);
    const [one, retry, other] = await Promise.all([first, first, second].map(
      (candidate) => claimPreviewBuild(controller(candidate))
    ));
    const claimed = [one, retry].filter((r) => r.state === "claimed");
    assert.equal(claimed.length, 1, JSON.stringify([one, retry]));
    assert.equal(other.state, "claimed");
    const { receipt } = claimed[0];
    const { generation } = second.entry;
    const count = writes.length;
    const release = (publishedDigest, proof = receipt) =>
      releasePreviewBuild({ ...controller(first), receipt: proof, publishedDigest });
    assert.equal((await claimPreviewBuild(controller(first))).state, "skipped");
    assert.equal((await release("sha256:" + "a".repeat(64))).state, "refused");
    const digest = publish(first);
    assert.equal((await release("sha256:" + "b".repeat(64))).state, "refused");
    assert.equal((await release(digest, other.receipt)).state, "refused");
    assert.equal(writes.length, count);
    assert.equal((await release(digest)).state, "released");
    assert.equal(first.entry.record.owner, null);
    assert.equal((await release(digest)).state, "refused");
    assert.equal((await claimPreviewBuild(controller(first))).state, "skipped");
    assert.equal(writes.length, count + 1);
    assert.equal(second.entry.generation, generation);
    assert.deepEqual(second.entry.record.owner.head_sha, sha("b"));
  });

  for (const change of ["head", "receipt approval"]) {
    test("release keeps ownership when the " + change + " changed before the call", async () => {
      const { add, world, controller, publish, writes } = setup();
      const candidate = add(1, sha("a"), null);
      const result = await claimPreviewBuild(controller(candidate));
      assert.equal(result.state, "claimed");
      const receipt = structuredClone(result.receipt);
      const publishedDigest = publish(candidate);
      const before = structuredClone(candidate.entry);
      const count = writes.length;
      if (change === "head") world.prs.get(1).head.sha = sha("b");
      else receipt.approval.neon_branch_id = "br-other";
      const release = await releasePreviewBuild({ ...controller(candidate), receipt, publishedDigest });
      assert.deepEqual(release, {
        state: "refused",
        reason: change === "head" ? "request-stale" : "release-unverified",
      });
      assert.equal(writes.length, count);
      assert.deepEqual(candidate.entry, before);
    });
  }

  for (const change of ["head", "demand", "approval", "lease", "rerun", "closed"]) {
    for (const operation of ["claim", "release"]) {
      test(operation + " refuses a late change to " + change, async () => {
        const { add, world, controller, writes, approvals, publish } = setup();
        const candidate = add(1, sha("a"), null);
        const pr = world.prs.get(1);
        let changed = false;
        const options = controller(candidate, () => {
          changed = true;
          if (change === "head") pr.head.sha = sha("b");
          if (change === "demand") pr.body = "## E2E flows\n- none\n";
          if (change === "approval") approvals[0].neon_branch_id = "br-replaced";
          if (change === "rerun") candidate.run.run_attempt++;
          if (change === "closed") pr.state = "closed";
        });
        if (change === "lease") {
          const read = options.readLease;
          options.readLease = () => changed ? undefined : read();
        }
        if (operation === "release") {
          const result = await claimPreviewBuild(controller(candidate));
          assert.equal(result.state, "claimed");
          options.receipt = result.receipt;
          options.publishedDigest = publish(candidate);
        }
        const count = writes.length;
        const result = await (operation === "claim" ? claimPreviewBuild : releasePreviewBuild)(options);
        assert.equal(changed, true);
        assert.equal(result.state, "refused");
        assert.equal(writes.length, count);
        assertNothingSensitive(result);
      });
    }
  }

  test("unverified inventory and a request naming another repository refuse without a write", async () => {
    const { add, controller, writes } = setup();
    const candidate = add(1, sha("a"), null);
    candidate.entry.unavailable = true;
    const result = await claimPreviewBuild(controller(candidate));
    assert.deepEqual(result, { state: "refused", reason: "evidence-unknown" });
    candidate.entry.unavailable = false;
    candidate.requested.repository_id++;
    assert.equal((await claimPreviewBuild(controller(candidate))).state, "refused");
    assert.equal(writes.length, 0);
  });

  test("a label alone permits a claim but none without the label does not", async () => {
    const { add, world, controller, writes } = setup();
    const candidate = add(1, sha("a"), null);
    const pr = world.prs.get(1);
    pr.body = "## E2E flows\n- none\n";
    assert.equal((await claimPreviewBuild(controller(candidate))).state, "refused");
    assert.equal(writes.length, 0);
    pr.labels = [{ name: "workspace-preview" }];
    assert.equal((await claimPreviewBuild(controller(candidate))).state, "claimed");
  });

  const phases = ["build", "publish"];
  const checkpoint = async (options, phase) => {
    const result = await verifyPreviewBuildCheckpoint({ ...options, phase });
    assertNothingSensitive(result);
    if (result.state === "refused") assert.equal("inputs" in result, false);
    return result;
  };
  const claimed = async (controller, candidate) => {
    const result = await claimPreviewBuild(controller(candidate));
    assert.equal(result.state, "claimed");
    return result.receipt;
  };

  const publication = async (suite, pr = 1) => {
    const { add, controller, publish } = suite;
    const candidate = add(pr, sha("a"), null);
    const receipt = await claimed(controller, candidate);
    const original = controller(candidate);
    const events = [];
    const policy = immutableRepository();
    const archive = "/trusted/synthetic-" + pr + "/image.tar";
    const archiveDigest = "d".repeat(64);
    const options = {
      ...original, receipt,
      request: async (input, init) => {
        if (new URL(input).hostname === "artifactregistry.googleapis.com") {
          events.push("policy");
          return Response.json(policy);
        }
        return original.request(input, init);
      },
      stageArtifact: async (identity) => {
        events.push("stage");
        assert.deepEqual(identity, { claim: receipt.claim, generation: receipt.generation });
        return { archive, archiveDigest };
      },
      pushImage: async (inputs) => {
        events.push("push");
        assert.deepEqual(inputs, {
          desired: candidate.requested.environment, archive, archiveDigest,
          accessToken: original.sandboxAccessToken,
        });
        assert.notEqual(candidate.entry.generation, receipt.generation);
        assert.equal(candidate.entry.record.owner.run_id, receipt.claim.run_id);
        return publish(candidate);
      },
    };
    return { options, candidate, events, policy };
  };

  test("trusted transfer isolates concurrent PRs and removes each staged archive after release", async (t) => {
    const suite = setup();
    const directories = await Promise.all([1, 2].map(async (pr) => {
      const { options, candidate, events } = await publication(suite, pr);
      const desired = candidate.requested.environment;
      const { calls, crane, digest, publishUploadedImage, pushed, upload } = await uploadFixture(t, desired);
      const request = (input, init) => {
        if (existsSync(pushed)) suite.publish(candidate);
        return options.request(input, init);
      };
      const expected = structuredClone(upload);
      const result = publishUploadedImage({ ...options, request, crane, upload });
      upload.image_tar_digest = "0".repeat(64);
      assert.deepEqual(await result, { state: "published", digest });
      assert.equal(candidate.entry.record.owner, null);
      assert.equal(readFileSync(pushed, "utf8"), desired.resources.image_repository + ":" + desired.version.image_tag);
      assert.ok(events.every((event) => event === "policy"));
      const directory = calls[0].directory;
      assert.deepEqual(calls, [{
        claim: options.receipt.claim, generation: options.receipt.generation,
        upload: expected, githubToken: credentials.GH_TOKEN, directory,
      }]);
      assert.equal(existsSync(directory), false);
      return directory;
    }));
    assert.notEqual(...directories);
  });

  for (const mode of ["partial", "policy", "lost", "missing-tool", "invalid-receipt"]) {
    test("trusted transfer leaves ownership intact and no archive on " + mode, async (t) => {
      const suite = setup();
      const { options, candidate, policy } = await publication(suite);
      const { calls, crane, publishUploadedImage, pushed, upload } =
        await uploadFixture(t, candidate.requested.environment, mode);
      const request = (input, init) => {
        if (mode === "policy" && calls.length) policy.dockerConfig.immutableTags = false;
        return options.request(input, init);
      };
      if (mode === "invalid-receipt") options.receipt.generation = "9";
      const result = await publishUploadedImage({
        ...options, request, crane: mode === "missing-tool" ? undefined : crane, upload,
      });
      assert.equal(result.state, "refused");
      assertNothingSensitive(result);
      assert.equal(calls.length, ["missing-tool", "invalid-receipt"].includes(mode) ? 0 : 1);
      for (const call of calls) assert.equal(existsSync(call.directory), false);
      assert.equal(existsSync(pushed), mode === "lost");
      assert.equal(suite.writes.length, mode === "lost" ? 2 : 1);
      assert.equal(candidate.entry.record.owner.run_id, options.receipt.claim.run_id);
    });
  }

  test("publication requires both trusted adapters and refuses a failed download without leaking it", async () => {
    const suite = setup();
    const { options, events } = await publication(suite);
    for (const missing of ["stageArtifact", "pushImage"]) {
      assert.deepEqual(await publishPreviewBuild({ ...options, [missing]: undefined }),
        { state: "refused", reason: "publisher-unconfigured" });
    }
    assert.deepEqual(events, []);
    options.stageArtifact = () => { throw new Error("private provider response"); };
    assert.deepEqual(await publishPreviewBuild(options), { state: "refused", reason: "artifact-unverified" });
    assert.equal(suite.writes.length, 1);
    assert.equal(events.includes("push"), false);
  });

  test("only one publisher can consume a receipt, independently of another PR at the same SHA", async () => {
    const suite = setup();
    const [first, second] = await Promise.all([publication(suite), publication(suite, 2)]);
    const results = await Promise.all([first, first, second].map(({ options }) => publishPreviewBuild(options)));
    assert.deepEqual(results.slice(0, 2).map((r) => r.state).sort(), ["published", "refused"]);
    assert.equal(results[2].state, "published");
    assert.notEqual(results.find((r) => r.state === "published").digest, results[2].digest);
    for (const { candidate, events, options } of [first, second]) {
      assert.equal(candidate.entry.record.owner, null);
      assert.equal((await publishPreviewBuild(options)).state, "refused");
      assert.equal(events.filter((e) => e === "push").length, 1);
    }
    assertNothingSensitive(results);
  });

  for (const change of ["policy", "bad archive", "lost approval", "moved head", "new generation", "image appeared"]) {
    test("never pushes on " + change + " before or during staging", async () => {
      const suite = setup();
      const { options, candidate, events, policy } = await publication(suite);
      if (change === "policy") policy.dockerConfig.immutableTags = false;
      const stage = options.stageArtifact;
      options.stageArtifact = async (identity) => {
        const archive = await stage(identity);
        if (change === "bad archive") archive.archiveDigest = "invalid";
        if (change === "lost approval") suite.approvals.length = 0;
        if (change === "moved head") suite.world.prs.get(1).head.sha = sha("b");
        if (change === "new generation") candidate.entry.generation = "999";
        if (change === "image appeared") suite.publish(candidate);
        return archive;
      };
      const result = await publishPreviewBuild(options);
      assert.equal(result.state, "refused");
      assert.equal(events.includes("stage"), change !== "policy");
      assert.equal(events.includes("push"), false);
      assert.equal(suite.writes.length, 1);
      assertNothingSensitive(result);
    });
  }

  for (const after of ["staging", "reservation"]) {
    test("stops before pushing if tags become mutable after " + after, async () => {
      const suite = setup();
      const { options, candidate, events, policy } = await publication(suite);
      const stage = options.stageArtifact;
      const request = options.request;
      options.stageArtifact = async (identity) => {
        const archive = await stage(identity);
        if (after === "staging") policy.dockerConfig.immutableTags = false;
        return archive;
      };
      options.request = async (input, init) => {
        const response = await request(input, init);
        if (after === "reservation" && new URL(input).hostname === "storage.googleapis.com" && init.method === "POST") {
          policy.dockerConfig.immutableTags = false;
        }
        return response;
      };
      assert.deepEqual(await publishPreviewBuild(options), {
        state: "refused", reason: after === "staging" ? "unauthorized" : "registry-unverified",
      });
      assert.equal(events.includes("push"), false);
      assert.equal(suite.writes.length, after === "staging" ? 1 : 2);
      assert.equal(candidate.entry.record.owner.run_id, options.receipt.claim.run_id);
    });
  }

  for (const change of ["lost reservation", "lost lease", "lost push", "wrong digest", "mutable after push"]) {
    test("keeps the record owned without retry on " + change, async () => {
      const suite = setup();
      const { options, candidate, events, policy } = await publication(suite);
      const request = options.request;
      const push = options.pushImage;
      options.request = async (input, init) => {
        const response = await request(input, init);
        if (new URL(input).hostname === "storage.googleapis.com" && init.method === "POST") {
          if (change === "lost reservation") throw new Error("private provider response");
        }
        return response;
      };
      const readLease = options.readLease;
      options.readLease = () => change === "lost lease" && suite.writes.length > 1 ? undefined : readLease();
      options.pushImage = async (inputs) => {
        const digest = await push(inputs);
        if (change === "lost push") throw new Error("private provider response");
        if (change === "mutable after push") policy.dockerConfig.immutableTags = false;
        return change === "wrong digest" ? "sha256:" + "f".repeat(64) : digest;
      };
      const result = await publishPreviewBuild(options);
      assert.equal(result.state, "refused");
      assert.doesNotMatch(JSON.stringify(result), /private provider response|generation/);
      assert.equal((await publishPreviewBuild(options)).state, "refused");
      assert.equal(events.filter((e) => e === "push").length,
        ["lost reservation", "lost lease"].includes(change) ? 0 : 1);
      assert.equal(suite.writes.length, 2);
      assert.equal(candidate.entry.record.owner.run_id, options.receipt.claim.run_id);
      assert.notEqual(candidate.entry.generation, options.receipt.generation);
    });
  }

  for (const phase of phases) {
    test("a " + phase + " checkpoint verifies the run's own claim without writing", async () => {
      const { add, controller, writes } = setup();
      const candidate = add(1, sha("a"), null);
      const receipt = await claimed(controller, candidate);
      const before = structuredClone(candidate.entry);
      const count = writes.length;
      const result = await checkpoint({ ...controller(candidate), receipt }, phase);
      assert.deepEqual(result, phase === "build"
        ? { state: "verified", phase, inputs: isolatedBuildInputs(candidate.requested.environment, receipt.generation) }
        : { state: "verified", phase });
      assert.equal(writes.length, count);
      assert.deepEqual(candidate.entry, before);
      // Verification is repeatable and never consumes the claim.
      assert.deepEqual(await checkpoint({ ...controller(candidate), receipt }, phase), result);
    });
  }

  test("a checkpoint names exactly one known phase", async () => {
    const { add, controller } = setup();
    const candidate = add(1, sha("a"), null);
    const receipt = await claimed(controller, candidate);
    for (const phase of [undefined, "release", "Build", ["build"]]) {
      assert.deepEqual(await checkpoint({ ...controller(candidate), receipt }, phase),
        { state: "refused", reason: "controller-unconfigured" });
    }
    assert.deepEqual(await verifyPreviewBuildCheckpoint(), { state: "refused", reason: "controller-unconfigured" });
  });

  test("a checkpoint refuses without every controller dependency, before any read", async () => {
    const { add, controller } = setup();
    const candidate = add(1, sha("a"), null);
    const receipt = await claimed(controller, candidate);
    for (const missing of ["request", "readPr", "readApprovals", "readLease", "requested"]) {
      const options = { ...controller(candidate), receipt, [missing]: undefined };
      let reads = 0;
      if (missing !== "request") options.request = async () => { reads++; return missingResources(new URL("https://x.invalid")); };
      const result = await checkpoint(options, "build");
      assert.deepEqual(result, { state: "refused", reason: "controller-unconfigured" }, missing);
      assert.equal(reads, 0, missing);
    }
    for (const missing of ["credentials", "env", "workflowId"]) {
      const result = await checkpoint({ ...controller(candidate), receipt, [missing]: undefined }, "build");
      assert.deepEqual(result, { state: "refused", reason: "controller-unverified" }, missing);
    }
    for (const sandboxAccessToken of [undefined, "", " "]) {
      const result = await checkpoint({ ...controller(candidate), receipt, sandboxAccessToken }, "publish");
      assert.deepEqual(result, { state: "refused", reason: "ownership-unverified" });
    }
  });

  test("a checkpoint needs this run's unchanged receipt and its live claim", async () => {
    const { add, controller, publish } = setup();
    const candidate = add(1, sha("a"), null);
    const options = controller(candidate);
    assert.deepEqual(await checkpoint({ ...options, receipt: undefined }, "build"),
      { state: "refused", reason: "receipt-unverified" });
    const receipt = await claimed(controller, candidate);
    const tamper = [
      (r) => { delete r.generation; },
      (r) => { r.generation = String(Number(r.generation) + 1); },
      (r) => { r.generation = Number(r.generation); },
      (r) => { r.claim.run_id = "999"; },
      (r) => { r.claim.head_sha = sha("b"); },
      (r) => { r.approval.vercel_deployment_id = "dpl_other"; },
    ];
    for (const [index, change] of tamper.entries()) {
      const forged = structuredClone(receipt);
      change(forged);
      const result = await checkpoint({ ...options, receipt: forged }, "build");
      assert.equal(result.state, "refused", String(index));
      assert.ok(["receipt-unverified", "ownership-unverified"].includes(result.reason), result.reason);
    }
    // Once released, the old receipt proves nothing.
    const released = await releasePreviewBuild({ ...options, receipt, publishedDigest: publish(candidate) });
    assert.equal(released.state, "released");
    assert.deepEqual(await checkpoint({ ...options, receipt }, "build"),
      { state: "refused", reason: "ownership-unverified" });
  });

  test("a checkpoint refuses once the image exists, even before release", async () => {
    const { add, controller, publish, writes } = setup();
    const candidate = add(1, sha("a"), null);
    const receipt = await claimed(controller, candidate);
    publish(candidate);
    const count = writes.length;
    for (const phase of phases) {
      assert.deepEqual(await checkpoint({ ...controller(candidate), receipt }, phase),
        { state: "refused", reason: "evidence-unverified" });
    }
    assert.equal(writes.length, count);
    assert.notEqual(candidate.entry.record.owner, null);
  });

  test("a checkpoint reverifies the approved deployment and database", async () => {
    for (const change of ["vercel", "neon", "neon-endpoint"]) {
      const { add, controller, world } = setup();
      const candidate = add(1, sha("a"), null);
      const receipt = await claimed(controller, candidate);
      if (change === "vercel") world.deployments.get(receipt.approval.vercel_deployment_id).readyState = "ERROR";
      if (change === "neon") world.branches.delete(receipt.approval.neon_branch_id);
      if (change === "neon-endpoint") world.endpoints.set(receipt.approval.neon_branch_id, []);
      const result = await checkpoint({ ...controller(candidate), receipt }, "build");
      assert.deepEqual(result, { state: "refused", reason: "evidence-unknown" }, change);
    }
  });

  for (const change of ["head", "demand", "approval", "lease", "rerun", "closed", "generation", "owner", "foreign owner", "terminal", "image"]) {
    for (const phase of phases) {
      test("a " + phase + " checkpoint refuses a change to " + change + " during provider reads", async () => {
        const { add, world, controller, writes, approvals, publish } = setup();
        const candidate = add(1, sha("a"), null);
        const receipt = await claimed(controller, candidate);
        const pr = world.prs.get(1);
        let changed = false;
        const options = { ...controller(candidate, () => {
          if (changed) return;
          changed = true;
          if (change === "head") pr.head.sha = sha("b");
          if (change === "demand") pr.body = "## E2E flows\n- none\n";
          if (change === "approval") approvals[0].neon_branch_id = "br-replaced";
          if (change === "rerun") candidate.run.run_attempt++;
          if (change === "closed") pr.state = "closed";
          if (change === "generation") candidate.entry.generation = String(Number(candidate.entry.generation) + 1);
          if (change === "owner") candidate.entry.record.owner = null;
          if (change === "foreign owner") candidate.entry.record.owner.run_id = "777";
          if (change === "terminal") Object.assign(candidate.run, { status: "completed", conclusion: "success" });
          if (change === "image") publish(candidate);
        }), receipt };
        if (change === "lease") {
          const read = options.readLease;
          options.readLease = () => changed ? undefined : read();
        }
        const count = writes.length;
        const result = await checkpoint(options, phase);
        assert.equal(changed, true);
        // Live, approval and authority drift shows after the reads; record and
        // attempt drift shows in the inventory's own bracket; a pushed image
        // is no longer the confirmed absence the claim was taken on.
        const expected = change === "image" ? "evidence-unverified"
          : ["generation", "owner", "foreign owner", "rerun", "terminal"].includes(change)
            ? "evidence-unknown" : "checkpoint-stale";
        assert.deepEqual(result, { state: "refused", reason: expected });
        assert.equal(writes.length, count);
      });
    }
  }

  test("a change between the reads and the final check refuses as lost ownership", async () => {
    const { add, controller } = setup();
    const candidate = add(1, sha("a"), null);
    const receipt = await claimed(controller, candidate);
    const options = { ...controller(candidate), receipt };
    const request = options.request;
    let recordReads = 0;
    options.request = async (input, init) => {
      const url = new URL(input);
      // The inventory's second record read is the last before the controller's own.
      if (url.host === "storage.googleapis.com" && url.searchParams.get("alt") === "media" && ++recordReads === 3) {
        const response = await request(input, init);
        candidate.entry.generation = String(Number(candidate.entry.generation) + 1);
        return response;
      }
      return request(input, init);
    };
    assert.deepEqual(await checkpoint(options, "publish"), { state: "refused", reason: "ownership-changed" });
  });

  test("each PR verifies only its own claim, beside another PR's build", async () => {
    const { add, controller, writes } = setup();
    const first = add(1, sha("a"), null);
    const second = add(2, sha("b"), null);
    const other = add(3, sha("c"), sha("c"));
    const [one, two] = await Promise.all([first, second].map((candidate) => claimed(controller, candidate)));
    const count = writes.length;
    const results = await Promise.all([
      checkpoint({ ...controller(first), receipt: one }, "build"),
      checkpoint({ ...controller(second), receipt: two }, "publish"),
      checkpoint({ ...controller(first), receipt: two }, "build"),
      checkpoint({ ...controller(second), receipt: one }, "build"),
      // Another run's claim of PR 3 is not this run's to verify.
      checkpoint({ ...controller(first), requested: other.requested, receipt: one }, "build"),
    ]);
    assert.deepEqual(results.slice(0, 2), [
      { state: "verified", phase: "build", inputs: isolatedBuildInputs(first.requested.environment, one.generation) },
      { state: "verified", phase: "publish" },
    ]);
    for (const result of results.slice(2)) assert.equal(result.state, "refused");
    assert.equal(writes.length, count);
  });

  test("a run never verifies a claim another run of the same PR holds", async () => {
    const { add, controller, approvals } = setup();
    const candidate = add(1, sha("a"), sha("a"));
    const options = controller(candidate);
    const receipt = {
      claim: {
        repository_id: String(repositoryId), environment_id: candidate.requested.environment.environment_id,
        pr_number: "1", workflow_id: "321", run_id: String(candidate.run.id), run_attempt: "1",
        workflow_sha: sha("f"), head_sha: sha("a"),
      },
      generation: candidate.entry.generation,
      approval: currentBuildApproval(approvals, candidate.requested.environment),
    };
    assert.equal((await checkpoint({ ...options, receipt }, "build")).state, "verified");
    candidate.entry.record.owner.run_id = "777";
    assert.deepEqual(await checkpoint({ ...options, receipt }, "build"),
      { state: "refused", reason: "ownership-unverified" });
  });
});
