import { immutableRepository, registryKey } from "./registry.test-utils.mjs";
import { discoverPreviewBranch } from "./discover-neon.mjs";
import { queueName } from "./queue.test-utils.mjs";
import { previewQueueStateKey } from "./queue-inventory.mjs";
import { deployQueueGrants, enqueueGrantFor, enqueueGrantKey } from "./published-queues.test-utils.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { coordinatorConnector } from "./coordinator.test-utils.mjs";
import { previewApprovalProposal } from "./approval-proposal.mjs";
import { prepareDiscoveredApproval, preparePreviewApproval, recordPreparedApproval, recordPreviewApproval } from "./approval-controller.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import { existsSync, readFileSync } from "node:fs";
import { uploadFixture } from "./upload.test-utils.mjs";
import { publishPreviewBuild } from "./build-publication.mjs";
import { isolatedBuildInputs } from "./build-inputs.mjs";
import { claimPreviewBuild, releasePreviewBuild, verifyPreviewBuildCheckpoint } from "./build-controller.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment, previewEnvironmentQueueTopics, previewRecordStack } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { revalidatePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";
import { currentBuildApproval, previewProviderInventory } from "./provider-inventory.mjs";
import {
  accept, concurrentPreviews, credentials, emptyWorld, firstRollout, host,
  integrationReady, liveEnv, missingResources, mintedToken, neonProject, openPr, projectId,
  protectedRun, providers, read, repository, repositoryId, roles, rollout, setup, sha, writerFingerprint,
} from "./provider-inventory.test-utils.mjs";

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
        if (url.host !== "storage.googleapis.com" ||
            init.headers?.Authorization === "Bearer " + options.deploymentRequestToken ||
            init.headers?.Authorization === "Bearer " + options.receiptAccessToken) {
          assert.doesNotMatch(JSON.stringify(init), /stub-writer/);
          return options.request(input, init);
        }
        if (init.headers.Authorization === "Bearer " + options.sandboxAccessToken) {
          assert.equal(init.method, "GET");
          if (url.pathname === root + "/o") {
            const prefix = url.searchParams.get("prefix");
            if (prefix === candidate.entry.name) {
              if (store.noHistory) return Response.json({});
              return Response.json({ items: [{ bucket, name: prefix, generation: candidate.entry.generation }] });
            }
            const { state } = requested.environment.resources;
            if (prefix === previewRecordStack + "/" + state.stage + "/") {
              store.recordReads = (store.recordReads ?? 0) + 1;
              return store.runtime?.(prefix, store.recordReads) ?? Response.json({});
            }
            assert.equal(prefix, state.stack + "/" + state.stage + "/");
            store.stageReads = (store.stageReads ?? 0) + 1;
            return store.stage?.(prefix, store.stageReads) ?? Response.json({});
          }
          if (store.noHistory && url.pathname === root + "/o/" + encodeURIComponent(candidate.entry.name)) {
            return new Response(null, { status: 404 });
          }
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
    return { input, store, decision, lease, run, rows, review, world: suite.world, build: candidate.entry };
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

  for (const [name, change] of Object.entries({
    "a record container": ({ store }) => {
      store.runtime = (prefix) => Response.json({ items: [{ name: prefix + "record.json" }] });
    },
    "a record lease on the second read": ({ store }) => {
      store.runtime = (prefix, count) => count === 1 ? Response.json({}) :
        Response.json({ items: [{ name: prefix + "__lease__.json" }] });
    },
    "an incomplete record listing": ({store}) => { store.runtime = () => Response.json({ nextPageToken: "more" }); },
    "only a deploy lease": ({ store }) => { store.stage = (prefix) => Response.json({ items: [{ name: prefix + ".lock" }] }); },
    "a service row on the second read": ({ store }) => {
      store.stage = (prefix, count) => count === 1 ? Response.json({}) :
        Response.json({ items: [{ name: prefix + "PreviewEnvironmentApi.json" }] });
    },
    "a failed listing": ({ store }) => { store.stage = () => new Response(null, {status: 403}); },
    "a busy build": ({ build }) => { build.record.owner = {
      run_id: "501", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("c"),
    }; },
    "an unreadable build with history": ({ build }) => { build.unavailable = true; },
    "a missing sandbox reader": ({ input }) => { delete input.sandboxAccessToken; },
    "a shared writer identity": ({ input }) => { input.sandboxAccessToken = input.approvalWriterToken; },
    "a build generation change": ({ build, store }) => {
      store.stage = () => { build.generation = String(Number(build.generation) + 1); return Response.json({}); };
    },
  })) {
    test("a reviewed push cannot displace a serving approval with " + name, async () => {
      const fixture = writerFixture();
      const { input, store, world } = fixture;
      const previous = integrationReady(world, 1, sha("c"));
      store.record.approvals.push({ ...previous, repository_id: String(repositoryId), pr_number: "1" });
      const original = structuredClone(store.record);
      change(fixture);
      assert.equal((await recordPreviewApproval(input)).state, "refused");
      assert.deepEqual(store.record, original);
      assert.equal(store.writes, 0);
    });
  }

  test("an unused preview may receive a new approval before its first build", async () => {
    const { input, store, rows, world } = writerFixture();
    const previous = integrationReady(world, 1, sha("c"));
    store.record.approvals.push({ ...previous, repository_id: String(repositoryId), pr_number: "1" });
    store.noHistory = true;
    assert.deepEqual(await recordPreviewApproval(input), { state: "approved", generation: "988" });
    assert.deepEqual(store.record.approvals, [rows[1], rows[0]]);
    assert.equal(store.stageReads, 2);
    assert.equal(store.recordReads, 2);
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
    assert.deepEqual(sibling.calls.slice(0, 2), ["stage", "record"]);
    assert.deepEqual(sibling.calls.slice(-2), ["stage", "record"]);
    assert.deepEqual(sibling.calls.slice(2, -2).sort(), ["accounts", "grants", "revisions", "secrets", "services"]);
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
      assert.equal(calls.length, when === 1 ? 2 : 9);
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
      assert.equal(calls.length, 9);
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
    ["recreated registry", "registry-unverified", ({ policy }) => { policy.createTime = "2026-12-15T12:00:00Z"; }],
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

  for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
    test("reuse refuses an account recreated under the same runtime email for " + role, async () => {
      const { runs: [own, sibling], plans, queues, suite } = concurrentPreviews();
      const email = own.deployed[role].revision.serviceAccount;
      const { live, row, key } = [...own.accounts.values()].find((item) => item.live.email === email);
      live.uniqueId = row.attr.uniqueId = "109999999999999999999";
      queues.putObject(key, row);
      const [refusal, valid] = await plans();
      assert.deepEqual(refusal, { state: "refused", reason: "accounts-unverified" });
      assert.equal(valid.action, "reuse");
      assert.equal((await sibling.controller.prepareProbe(valid)).state, "prepared");
      assert.deepEqual(suite.writes, []);
    });
  }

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

  test("the pilot's shared subject cannot authorize a first provision or an existing rollout", async () => {
    const { runs, suite } = concurrentPreviews();
    const provision = firstRollout(suite, 3);
    const plan = await provision.controller.planRollout();
    assert.equal(plan.action, "provision");
    suite.federation.provider.attributeMapping["google.subject"] = "assertion.sub";
    const refusal = { state: "refused", reason: "frontend-federation-unverified" };
    assert.deepEqual(await provision.controller.inspectInitialProvision(plan), refusal);
    for (const { controller } of runs) assert.deepEqual(await controller.planRollout(), refusal);
    assert.deepEqual(suite.writes, []);
  });

  for (const change of ["sibling grant", "policy etag", "rewritten member", "missing grant"]) {
    test("only the affected deployment loses its prepared probe after " + change, async () => {
      const { suite, runs: [own, sibling], plans, queues } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
      const [first, second] = await plans();
      const probe = await own.controller.prepareProbe(first);
      assert.equal(probe.state, "prepared");
      const { key, row, policy, member } = own.frontend;
      assert.equal(JSON.stringify(probe).includes(member), false);
      assert.equal(JSON.stringify(probe).includes(policy.etag), false);
      if (change === "sibling grant") policy.bindings[0].members[0] = sibling.frontend.member;
      if (change === "missing grant") queues.objects.delete(key);
      if (change === "policy etag") policy.etag = "AgME";
      if (change === "rewritten member") queues.putObject(key, row);
      const [result, other] = await Promise.all([
        own.controller.recheckProbe(probe), sibling.controller.prepareProbe(second),
      ]);
      const reason = change === "policy etag" || change === "rewritten member"
        ? "rollout-changed" : "frontend-access-unverified";
      assert.deepEqual(result, { state: "refused", reason });
      assert.equal(other.state, "prepared");
      assert.deepEqual(suite.writes, []);
    });
  }

  // Every change a deploy or an operator can make to a published queue.
  const queueChanges = {
    "queue policy etag": [({ desired }, queues) => {
      queues.queuePolicies.get(queueName(desired, "workspace-paid-fulfillment")).etag = "CAk=";
    }, "rollout-changed"],
    "queue row": [({ desired }, queues) => {
      const key = previewQueueStateKey(desired.environment_id, "workspace-email-automation-unit");
      queues.putObject(key, queues.objects.get(key).body);
    }, "rollout-changed"],
    "enqueue grant row": [({ queueGrants }, queues) => {
      const key = queueGrants["workspace-late-payment-recovery"].worker;
      queues.putObject(key, queues.objects.get(key).body);
    }, "rollout-changed"],
    "missing enqueue grant": [({ queueGrants }, queues) => {
      queues.objects.delete(queueGrants["workspace-cache-invalidation"].api);
    }, "published-queues-unverified"],
    "foreign enqueue grant": [({ queueGrants, desired }, queues, sibling) => {
      const topic = "workspace-cache-invalidation";
      const { logicalId } = enqueueGrantKey(desired, topic, "worker");
      queues.putObject(queueGrants[topic].worker, memberRow(logicalId, enqueueGrantFor(sibling.desired, topic, "worker")));
    }, "published-queues-unverified"],
    "stray hold cleanup worker grant": [({ desired }, queues) => {
      const topic = "workspace-reservation-hold-cleanup";
      const { logicalId, key } = enqueueGrantKey(desired, topic, "worker");
      queues.putObject(key, memberRow(logicalId, enqueueGrantFor(desired, topic, "worker")));
    }, "published-queues-unverified"],
    "unpublished queue": [({ desired, queueGrants }, queues) => {
      const topic = "workspace-reservation-hold-cleanup";
      queues.queuePolicies.get(queueName(desired, topic)).bindings = [];
      for (const key of Object.values(queueGrants[topic])) queues.objects.delete(key);
    // The planner's own queue observation refuses an empty policy first.
    }, "evidence-unknown"],
  };

  for (const [change, [apply, reason]] of Object.entries(queueChanges)) {
    test("a same-head sibling keeps its probe while the other preview's " + change + " changes", async () => {
      const { suite, runs: [own, sibling], plans, queues } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
      const [first, second] = await plans();
      const probe = await own.controller.prepareProbe(first);
      assert.equal(probe.state, "prepared");
      for (const etag of [...queues.queuePolicies.values()].map((policy) => policy.etag)) {
        assert.equal(JSON.stringify(probe).includes(etag), false);
      }
      apply(own, queues, sibling);
      const [result, other] = await Promise.all([
        own.controller.recheckProbe(probe), sibling.controller.prepareProbe(second),
      ]);
      assert.deepEqual(result, { state: "refused", reason });
      assert.equal(other.state, "prepared");
      assert.equal(Object.hasOwn(other, "publishedQueues"), false);
      // A fresh plan pins the new evidence; refused evidence stays refused.
      const fresh = await own.controller.planRollout();
      if (reason === "rollout-changed") {
        assert.equal(fresh.action, "reuse");
        const again = await own.controller.prepareProbe(fresh);
        assert.deepEqual(await own.controller.recheckProbe(again), { state: "unchanged" });
      } else {
        assert.deepEqual(fresh, { state: "refused", reason });
      }
      assert.deepEqual(suite.writes, []);
    });
  }

  test("pending tasks on a published queue keep a serving preview's probe", async () => {
    const { runs: [own], queues } = concurrentPreviews();
    const probe = await own.controller.prepareProbe(await own.controller.planRollout());
    for (const topic of Object.keys(previewEnvironmentQueueTopics)) {
      queues.tasks.set(queueName(own.desired, topic), { tasks: [{}] });
    }
    assert.deepEqual(await own.controller.recheckProbe(probe), { state: "unchanged" });
  });

  test("a serving preview without recorded enqueue grants cannot reuse or update", async () => {
    for (const updating of [false, true]) {
      const { runs: [own, sibling], queues, plans } = concurrentPreviews(undefined, updating);
      for (const keys of Object.values(own.queueGrants)) {
        for (const key of Object.values(keys)) queues.objects.delete(key);
      }
      const [plan, other] = await plans();
      if (updating) {
        assert.equal(plan.action, "provision");
        assert.deepEqual(await own.controller.inspectUpdate(plan),
          { state: "refused", reason: "published-queues-unverified" });
      } else {
        assert.deepEqual(plan, { state: "refused", reason: "published-queues-unverified" });
      }
      assert.equal((await sibling.controller.prepareProbe(other)).state, "prepared");
      // Recording the grants again restores the same evidence path.
      deployQueueGrants(queues, own.desired);
      const restored = await own.controller.planRollout();
      assert.equal(restored.action, updating ? "provision" : "reuse");
    }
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
    ["a service bound to a retired account", "accounts-unverified", (own) => {
      own.serviceRows.api.row.attr.serviceAccountUniqueId = "109999999999999999999";
    }],
    ["recreated runtime account", "accounts-unverified", (own) => { own.accounts.values().next().value.live.uniqueId = "987654321"; }],
    ["grant already moved to the new deployment", "frontend-access-unverified", (own) => {
      const { policy, row, member } = own.frontend;
      const moved = member.replace("dpl_previous", "dpl_1xaaaaaa");
      policy.bindings[0].members[0] = row.attr.member = row.props.member = moved;
    }],
    ["changed database policy", "database-access-unverified", (own) => { own.accessPolicy.bindings = []; }],
    ["disabled database version", "database-version-unverified", (own) => { own.metadata.state = "DISABLED"; }],
    ["a missing settings container", "settings-secret-unverified", (own) => { own.settings.live.name = "missing"; }],
    ["a changed settings policy", "settings-access-unverified", (own) => { own.settingsPolicy.bindings = []; }],
    ["a disabled settings version", "settings-version-unverified", (own) => { own.settingsVersion.state = "DISABLED"; }],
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
    ["service invoker row", "rollout-changed", ({ invokers }, queues) => {
      const { key, row } = invokers.api;
      queues.putObject(key, row);
    }],
    ["direct service policy etag", "rollout-changed", ({ deployed }) => {
      deployed["tasks-worker"].policy.etag = "AwQ=";
    }],
    ["frontend grant row", "rollout-changed", ({ frontend }, queues) => {
      queues.putObject(frontend.key, frontend.row);
    }],
    ["policy etag", "rollout-changed", (own) => { own.accessPolicy.etag = "changed"; }],
    ["settings policy etag", "rollout-changed", (own) => { own.settingsPolicy.etag = "AQID"; }],
    ["settings version etag", "rollout-changed", (own) => { own.settingsVersion.etag = '"another"'; }],
    ["new tasks", "queue-draining", (own, queues) => {
      queues.tasks.set(queueName(own.desired, "workspace-cache-invalidation"), { tasks: [{}] });
    }],
    ["queue policy etag", "rollout-changed", (own, queues) => queueChanges["queue policy etag"][0](own, queues)],
    ["queue row", "rollout-changed", (own, queues) => queueChanges["queue row"][0](own, queues)],
    ["enqueue grant row", "rollout-changed", (own, queues) => queueChanges["enqueue grant row"][0](own, queues)],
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
    for (const change of ["recreated", "rewritten", "reconciled", "retired"]) {
      const { runs, plans, queues, suite } = concurrentPreviews();
      const [own, sibling] = runs;
      const [first, second] = await plans();
      assert.equal(first.action, "reuse", first.reason);
      assert.deepEqual(own.accountReads.toSorted(), [...own.accounts.keys()].sort());
      const { live, row, key } = own.accounts.values().next().value;
      assert.equal(JSON.stringify(first).includes(live.uniqueId), false);
      if (change !== "rewritten") live.uniqueId = "109999999999999999999";
      if (change === "reconciled" || change === "retired") row.attr.uniqueId = live.uniqueId;
      if (change === "reconciled") own.serviceRows.api.row.attr.serviceAccountUniqueId = live.uniqueId;
      if (change === "rewritten") queues.putObject(key, row);
      first.accountIdentities = {};
      const [failed, prepared] = await Promise.all([
        own.controller.prepareProbe(first), sibling.controller.prepareProbe(second),
      ]);
      const inconsistent = change === "recreated" || change === "retired";
      assert.deepEqual(failed, {
        state: "refused", reason: inconsistent ? "accounts-unverified" : "rollout-changed",
      });
      assert.equal(own.policyReads.length, inconsistent ? 1 : 2);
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

  test("two PRs at the same SHA each prepare a probe for their own deployment", async () => {
    const { suite, runs, plans } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
    const initial = await plans();
    for (const plan of initial) assert.equal(plan.action, "reuse", plan.reason);
    const prepared = await Promise.all(runs.map(({ controller }, i) => controller.prepareProbe(initial[i])));
    for (const [index, probe] of prepared.entries()) {
      const { candidate, desired } = runs[index];
      assert.equal(probe.state, "prepared", probe.reason);
      assert.equal(candidate.requested.head_sha, sha("a"));
      assert.equal(probe.rollout.environment_id, desired.environment_id);
      assert.equal(probe.rollout.head_sha, sha("a"));
      assert.equal(probe.approval.vercel_deployment_id, suite.approvals[index].vercel_deployment_id);
      assert.equal(probe.deploymentOrigin, "https://" + host(index + 1, sha("a")));
    }
    assert.notEqual(prepared[0].approval.vercel_deployment_id, prepared[1].approval.vercel_deployment_id);
    assert.deepEqual(suite.writes, []);
  });

  test("only the original controller can consume a prepared probe once, independently of the caller's copy", async () => {
    const { suite, runs, plans } = concurrentPreviews();
    const [plan] = await plans();
    const { controller } = runs[0];
    const prepared = await controller.prepareProbe(plan);
    assert.equal(prepared.state, "prepared");
    const refused = { state: "refused", reason: "rollout-unverified" };
    assert.deepEqual(await runs[1].controller.recheckProbe(prepared), refused);
    assert.deepEqual(await controller.recheckProbe(structuredClone(prepared)), refused);
    assert.deepEqual(await controller.recheckProbe(plan), refused);
    assert.deepEqual(await controller.recheckRollout(prepared), refused);
    prepared.rollout.head_sha = sha("f");
    prepared.servingDatabase.version = "999";
    prepared.approval.vercel_deployment_id = "dpl_other";
    assert.deepEqual(await Promise.all([controller.recheckProbe(prepared), controller.recheckProbe(prepared)]),
      [{ state: "unchanged" }, refused]);
    assert.deepEqual(await controller.recheckProbe(prepared), refused);
    assert.deepEqual(suite.writes, []);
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

  test("a tasks worker cannot substitute a sibling callback at planning or reuse", async () => {
    const { suite, runs, plans } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
    const [own, sibling] = runs;
    const pin = run => run.deployed["tasks-worker"].revision.containers[0].env
      .find(item => item.name === "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256");
    const [first, second] = await plans();
    assert.equal(first.action, "reuse");
    assert.equal(second.action, "reuse");
    assert.notEqual(pin(own).value, pin(sibling).value);
    pin(own).value = pin(sibling).value;
    const refusal = { state: "refused", reason: "binding-changed" };
    assert.deepEqual(await own.controller.planRollout(), refusal);
    assert.deepEqual(await own.controller.prepareProbe(first), refusal);
    assert.equal((await sibling.controller.prepareProbe(second)).state, "prepared");
    assert.deepEqual(suite.writes, []);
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

  test("an absent, mutable or replaced repository cannot acquire the build slot", async () => {
    for (const change of ["missing", "mutable", "replaced", "unowned", "state-rewritten"]) {
      const suite = setup();
      const candidate = suite.add(1, sha("a"), null);
      const [policy] = suite.repositories.values();
      if (change === "missing") suite.repositories.clear();
      if (change === "mutable") policy.dockerConfig.immutableTags = false;
      if (change === "unowned") suite.registryState.objects.clear();
      const options = suite.controller(candidate, () => {
        if (change === "replaced") policy.createTime = "2026-12-16T00:00:00Z";
        if (change === "state-rewritten") {
          const key = registryKey(candidate.requested.environment);
          suite.registryState.putObject(key, suite.registryState.objects.get(key).body);
        }
      });
      const result = await claimPreviewBuild(options);
      assert.equal(result.state, "refused");
      assert.deepEqual(suite.writes, []);
    }
  });

  test("a replacement after claim blocks build, transfer and release, leaving the slot owned", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    const options = suite.controller(candidate);
    const { receipt } = await claimPreviewBuild(options);
    const [policy] = suite.repositories.values();
    assert.equal(receipt.repositoryIdentity.created, policy.createTime);
    policy.createTime = "2026-12-16T00:00:00Z";
    const refusal = { state: "refused", reason: "registry-unverified" };
    for (const phase of ["build", "publish"]) {
      assert.deepEqual(await verifyPreviewBuildCheckpoint({ ...options, receipt, phase }), refusal);
    }
    const publishedDigest = suite.publish(candidate);
    assert.deepEqual(await releasePreviewBuild({ ...options, receipt, publishedDigest }), refusal);
    assert.equal(suite.writes.length, 1);
    assert.equal(candidate.entry.generation, receipt.generation);
  });

  test("rewriting only the registry row invalidates a claim without disturbing a sibling", async () => {
    const suite = setup();
    const [first, second] = [1, 2].map((n) => suite.add(n, sha("a"), null));
    const a = suite.controller(first);
    const b = suite.controller(second);
    const [one, two] = await Promise.all([claimPreviewBuild(a), claimPreviewBuild(b)]);
    assert.equal(one.state, "claimed");
    assert.equal(two.state, "claimed");
    const key = registryKey(first.requested.environment);
    const state = suite.registryState;
    state.putObject(key, state.objects.get(key).body);
    assert.deepEqual(await verifyPreviewBuildCheckpoint({ ...a, receipt: one.receipt, phase: "publish" }),
      { state: "refused", reason: "registry-unverified" });
    assert.equal((await verifyPreviewBuildCheckpoint({ ...b, receipt: two.receipt, phase: "build" })).state, "verified");
    const publishedDigest = suite.publish(first);
    assert.deepEqual(await releasePreviewBuild({ ...a, receipt: one.receipt, publishedDigest }),
      { state: "refused", reason: "registry-unverified" });
    assert.equal(suite.writes.length, 2);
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
    const policy = immutableRepository(candidate.requested.environment);
    const archive = "/trusted/synthetic-" + pr + "/image.tar";
    const archiveDigest = "d".repeat(64);
    const options = {
      ...original, receipt,
      request: async (input, init) => {
        if (new URL(input).hostname === "artifactregistry.googleapis.com") {
          assert.equal(new URL(input).pathname, "/v1/" + policy.name);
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

  test("a recreated repository under the same name invalidates the publication", async () => {
    const suite = setup();
    const { options, events, policy } = await publication(suite);
    const stage = options.stageArtifact;
    options.stageArtifact = async (identity) => {
      const artifact = await stage(identity);
      policy.createTime = "2026-12-16T00:01:02.123456Z";
      return artifact;
    };
    assert.deepEqual(await publishPreviewBuild(options), { state: "refused", reason: "unauthorized" });
    assert.equal(events.includes("push"), false);
    assert.equal(suite.writes.length, 1);
  });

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
    const { add, controller, approvals, registryState } = setup();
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
      repositoryIdentity: {
        created: immutableRepository(candidate.requested.environment).createTime,
        generation: registryState.objects.get(registryKey(candidate.requested.environment)).generation,
      },
    };
    assert.equal((await checkpoint({ ...options, receipt }, "build")).state, "verified");
    candidate.entry.record.owner.run_id = "777";
    assert.deepEqual(await checkpoint({ ...options, receipt }, "build"),
      { state: "refused", reason: "ownership-unverified" });
  });
});

test("an invoker row or direct policy drift cannot authorize a probe, even at the same head", async () => {
  for (const change of [
    ({ invokers }, queues) => queues.putObject(invokers.api.key, invokers.api.row),
    ({ deployed }) => { deployed["scheduler-worker"].policy.etag = "AwQ="; },
    ({ deployed }) => {
      deployed.api.policy.bindings.push({
        role: "roles/run.viewer", members: deployed.api.policy.bindings[0].members,
      });
    },
  ]) {
    const { runs: [own, sibling], plans, queues } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
    const [plan, other] = await plans();
    const prepared = await own.controller.prepareProbe(plan);
    assert.equal(prepared.state, "prepared", prepared.reason);
    change(own, queues);
    assert.equal((await own.controller.recheckProbe(prepared)).state, "refused");
    assert.equal((await sibling.controller.prepareProbe(other)).state, "prepared");
  }
});

describe("standalone build provenance and closure history", () => {
  const softDeleted = (name) => Response.json({
    items: [{ bucket: "deskohub-workspace-sandbox-preview-environments-state", name, generation: "919" }],
  });

  test("claim, checkpoint, publish and release refuse missing, duplicate or unreadable journal access without writing", async () => {
    const suite = setup();
    const candidate = suite.add(1, sha("a"), null);
    const base = suite.controller(candidate);
    for (const token of ["deploymentRequestToken", "receiptAccessToken"]) {
      for (const value of [
        undefined, base.sandboxAccessToken, base.credentials.GH_TOKEN, base.credentials.NEON_API_KEY,
        base.credentials.VERCEL_CLIENT_SECRET,
        base[token === "deploymentRequestToken" ? "receiptAccessToken" : "deploymentRequestToken"],
      ]) {
        assert.deepEqual(await claimPreviewBuild({ ...base, [token]: value }), {
          state: "refused", reason: "deployment-unverified",
        });
      }
      const refused = async (input, init) =>
        init?.headers?.Authorization === "Bearer " + base[token]
          ? new Response(null, { status: 403 })
          : base.request(input, init);
      assert.deepEqual(await claimPreviewBuild({ ...base, request: refused }), {
        state: "refused", reason: "deployment-unverified",
      });
    }
    assert.deepEqual(suite.writes, []);

    const { receipt } = await claimPreviewBuild(base);
    assert.ok(receipt);
    assert.equal(suite.writes.length, 1);

    for (const prefix of [
      "preview-deployment-confirmations/v1/",
      "preview-drains/v1/",
      "preview-drain-confirmations/v1/",
    ]) {
      const request = async (input, init) => {
        const url = new URL(input);
        if (url.host === "storage.googleapis.com" && url.searchParams.get("softDeleted") === "true" &&
            url.searchParams.get("prefix")?.startsWith(prefix)) {
          return softDeleted(url.searchParams.get("prefix"));
        }
        return base.request(input, init);
      };
      assert.deepEqual(await verifyPreviewBuildCheckpoint({ ...base, request, receipt, phase: "build" }), {
        state: "refused", reason: "deployment-unverified",
      }, prefix);
      assert.deepEqual(await publishPreviewBuild({
        ...base, request, receipt,
        stageArtifact: async () => assert.fail("must not stage"),
        pushImage: async () => assert.fail("must not push"),
      }), { state: "refused", reason: "deployment-unverified" }, prefix);
      const digest = suite.publish(candidate);
      assert.deepEqual(await releasePreviewBuild({ ...base, request, receipt, publishedDigest: digest }), {
        state: "refused", reason: "deployment-unverified",
      }, prefix);
      delete suite.images[candidate.requested.environment.version.image_tag];
    }
    assert.equal(suite.writes.length, 1);
  });

  test("claim and release refuse late drift before write without writing and refuse drift on readback", async () => {
    for (const stage of ["before-write", "readback"]) {
      const suite = setup();
      const candidate = suite.add(1, sha("a"), null);
      const base = suite.controller(candidate);
      let damaged = false;
      const request = async (input, init) => {
        const url = new URL(input);
        if (stage === "before-write" && url.hostname.endsWith("-docker.pkg.dev")) damaged = true;
        if (damaged && url.host === "storage.googleapis.com" && url.searchParams.get("softDeleted") === "true" &&
            url.searchParams.get("prefix")?.startsWith("preview-drains/v1/")) {
          return softDeleted(url.searchParams.get("prefix"));
        }
        const response = await base.request(input, init);
        if (stage === "readback" && url.host === "storage.googleapis.com" && init?.method === "POST") {
          damaged = true;
        }
        return response;
      };
      const result = await claimPreviewBuild({ ...base, request });
      assert.equal(result.state, "refused", stage);
      if (stage === "before-write") {
        assert.equal(result.reason, "unauthorized");
        assert.deepEqual(suite.writes, []);
      } else {
        assert.equal(result.reason, "deployment-unverified");
        assert.equal(suite.writes.length, 1);
      }
    }
  });
});
