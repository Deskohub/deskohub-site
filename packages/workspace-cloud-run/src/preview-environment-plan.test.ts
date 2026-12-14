import { describe, expect, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "./preview-environment.mjs";
import { planPreviewEnvironment } from "./preview-environment-plan.mjs";

// A synthetic sandbox: resources keyed by their provider names. The inventory
// answers only for the names one environment owns and logs every lookup, so a
// test can prove a plan never reads another PR's resources.
type Service = {
  name: string;
  ready: boolean;
  labels: Record<string, string>;
  commit_sha: string;
  image_digest: string;
  deployment_id: string;
  database_branch_id: string;
  branch_tag: string;
};
type Queue = {
  name: string;
  environment_id: string;
  owned: boolean;
  target_safe: boolean;
  grants_safe: boolean;
  running: boolean;
  pending: boolean;
};
type World = {
  services: Map<string, Service | "unknown">;
  queues: Map<string, Queue | "unknown">;
  images: Map<
    string,
    { tag: string; digest: string; labels: Record<string, string> }
  >;
  deployments: Map<
    string,
    {
      deployment_id: string;
      git_ref: string;
      commit_sha: string;
      ready: boolean;
    }
  >;
  databases: Map<
    string,
    { branch_id: string; branch_name: string; integration_owned: boolean }
  >;
  builds: { environment_id: string; head_sha: string }[];
  reads: string[];
};

const repositoryId = 1015951989;
const sha = (char: string) => char.repeat(40);
const digest = (char: string) => `sha256:${char.repeat(64)}`;
const roles = ["api", "tasks-worker", "scheduler-worker"] as const;

const emptyWorld = (): World => ({
  services: new Map(),
  queues: new Map(),
  images: new Map(),
  deployments: new Map(),
  databases: new Map(),
  builds: [],
  reads: [],
});

const liveRequest = (
  pr: number,
  headSha: string,
  headRef = `feat/pr-${pr}`,
  flows = "admin"
) => ({
  schema: "workspace-preview-request/v1",
  request_id: `pr-${pr}-${headSha}`,
  environment_key: `pr-${pr}`,
  repository_id: repositoryId,
  pr_number: pr,
  head_sha: headSha,
  head_ref: headRef,
  base_ref: "main",
  demand: flows === "none" ? "preview" : "preview-and-e2e",
  flows,
  run_e2e: flows !== "none",
});

const requested = (pr: number, headSha: string, headRef?: string) => {
  const request = liveRequest(pr, headSha, headRef);
  return { ...request, environment: desiredPreviewEnvironment(request) };
};

const present = <T>(value: T) => ({ state: "present" as const, value });
const absent = { state: "absent" as const };

const worldInventory = (world: World) => ({
  observe: (desired: ReturnType<typeof desiredPreviewEnvironment>) => {
    const read = <T>(key: string, map: Map<string, T>) => {
      world.reads.push(key);
      const value = map.get(key);
      if (value === "unknown")
        return { state: "unknown" as const, reason: "provider" };
      return value === undefined ? absent : present(value);
    };
    return {
      frontend: read(
        `${desired.branch.vercel_git_branch}@${desired.version.head_sha}`,
        world.deployments
      ),
      database: read(desired.branch.neon_branch_name, world.databases),
      image: read(desired.version.image_tag, world.images),
      builds: present({
        generation: "123",
        in_flight: world.builds.filter(
          (build) => build.environment_id === desired.environment_id
        ),
      }),
      services: Object.fromEntries(
        roles.map((role) => [
          role,
          read(desired.resources.services[role], world.services),
        ])
      ),
      queues: Object.fromEntries(
        Object.entries(desired.resources.queues).map(([topic, name]) => [
          topic,
          read(name, world.queues),
        ])
      ),
    };
  },
});

/** Records the integration-owned frontend and database of a PR head. */
const integrationReady = (
  world: World,
  pr: number,
  headSha: string,
  headRef = `feat/pr-${pr}`
) => {
  const deploymentId = `dpl_${pr}${headSha.slice(0, 6)}`;
  world.deployments.set(`${headRef}@${headSha}`, {
    deployment_id: deploymentId,
    git_ref: headRef,
    commit_sha: headSha,
    ready: true,
  });
  world.databases.set(`preview/${headRef}`, {
    branch_id: `br-pr-${pr}`,
    branch_name: `preview/${headRef}`,
    integration_owned: true,
  });
  return { deploymentId, branchId: `br-pr-${pr}` };
};

/** Records a PR's whole environment ready at a head. */
const environmentReady = (
  world: World,
  pr: number,
  headSha: string,
  imageDigest = digest(headSha[0] ?? "0")
) => {
  const desired = desiredPreviewEnvironment(liveRequest(pr, headSha));
  const { deploymentId, branchId } = integrationReady(world, pr, headSha);
  const labels = { ...desired.resources.labels };
  world.images.set(desired.version.image_tag, {
    tag: desired.version.image_tag,
    digest: imageDigest,
    labels: { ...labels, [previewEnvironmentLabels.commit]: headSha },
  });
  for (const role of roles) {
    world.services.set(desired.resources.services[role], {
      name: desired.resources.services[role],
      ready: true,
      labels: { ...labels, [previewEnvironmentLabels.commit]: headSha },
      commit_sha: headSha,
      image_digest: imageDigest,
      deployment_id: deploymentId,
      database_branch_id: branchId,
      branch_tag: desired.branch.backend_branch_tag,
    });
  }
  queuesReady(world, pr);
  return desired;
};

/** Records a PR's own queues, running, safe and empty. */
const queuesReady = (world: World, pr: number) => {
  const desired = desiredPreviewEnvironment(liveRequest(pr, sha("a")));
  for (const name of Object.values(desired.resources.queues)) {
    world.queues.set(name, {
      name,
      environment_id: desired.environment_id,
      owned: true,
      target_safe: true,
      grants_safe: true,
      running: true,
      pending: false,
    });
  }
};

type Observation = ReturnType<ReturnType<typeof worldInventory>["observe"]>;
type PlanInput = Parameters<typeof planPreviewEnvironment>[0];

const plan = (
  world: World,
  pr: number,
  headSha: string,
  live: PlanInput["live"] = { ok: true, request: liveRequest(pr, headSha) }
) =>
  planPreviewEnvironment({
    requested: requested(pr, headSha),
    live,
    inventory: worldInventory(world),
  });

const queueTopics = Object.keys(
  desiredPreviewEnvironment(liveRequest(1, sha("a"))).resources.queues
);
const queueComponents = queueTopics.map((topic) => `queue:${topic}`);

const queue = (world: World, pr: number, topic: string) => {
  const queues: Record<string, string> = desiredPreviewEnvironment(
    liveRequest(pr, sha("a"))
  ).resources.queues;
  const value = world.queues.get(queues[topic] ?? "");
  if (!value || value === "unknown") throw new Error("no queue");
  return value;
};

/** Plans PR 1 at `a` with one change to what the inventory returns. */
const planObserved = (
  world: World,
  corrupt: (observed: Observation, world: World) => unknown
) => {
  const inventory = worldInventory(world);
  return planPreviewEnvironment({
    requested: requested(1, sha("a")),
    live: { ok: true, request: liveRequest(1, sha("a")) },
    inventory: {
      observe: (desired) => corrupt(inventory.observe(desired), world),
    },
  });
};

const service = (world: World, pr: number, role: (typeof roles)[number]) => {
  const name = desiredPreviewEnvironment(liveRequest(pr, sha("a"))).resources
    .services[role];
  const value = world.services.get(name);
  if (!value || value === "unknown") throw new Error("no service");
  return value;
};

describe("live revalidation", () => {
  test.each([
    [
      "the head moved",
      { ok: true, request: liveRequest(1, sha("b")) },
      "stop",
      "head-moved",
    ],
    [
      "the head ref moved",
      { ok: true, request: liveRequest(1, sha("a"), "feat/renamed") },
      "stop",
      "head-ref-moved",
    ],
    ["the PR closed", { ok: false, reason: "pr-closed" }, "stop", "pr-closed"],
    [
      "the demand was withdrawn",
      { ok: false, reason: "no-demand" },
      "stop",
      "no-demand",
    ],
    [
      "the PR is unreadable",
      { ok: false, reason: "pr-unreadable" },
      "refuse",
      "live-unverified",
    ],
    [
      "the PR keeps changing",
      { ok: false, reason: "pr-changing" },
      "refuse",
      "live-unverified",
    ],
    [
      "the live read is malformed",
      { request: liveRequest(1, sha("a")) },
      "refuse",
      "live-unverified",
    ],
    [
      "the live PR is another PR",
      { ok: true, request: liveRequest(2, sha("a")) },
      "refuse",
      "request-mismatch",
    ],
  ])("acts on nothing when %s", async (_name, live, action, reason) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await plan(world, 1, sha("a"), live);
    expect(result).toMatchObject({ action, reason, requires_approval: false });
    expect(world.reads).toEqual([]);
  });

  test("never trusts an identity the request carries", async () => {
    const world = emptyWorld();
    environmentReady(world, 2, sha("a"));
    const forged = requested(1, sha("a"));
    const other = desiredPreviewEnvironment(liveRequest(2, sha("a")));
    const result = await planPreviewEnvironment({
      requested: { ...forged, environment: other },
      live: { ok: true, request: liveRequest(1, sha("a")) },
      inventory: worldInventory(world),
    });
    expect(result).toMatchObject({
      action: "refuse",
      reason: "identity-mismatch",
    });
    expect(world.reads).toEqual([]);
  });

  test("serves a demand edit on the same head without another build", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await plan(world, 1, sha("a"), {
      ok: true,
      request: liveRequest(1, sha("a"), undefined, "all"),
    });
    expect(result).toMatchObject({
      action: "reuse",
      flows: "all",
      run_e2e: true,
    });
  });
});

describe("inventory evidence", () => {
  test("refuses without an authoritative inventory instead of assuming absence", async () => {
    const result = await planPreviewEnvironment({
      requested: requested(1, sha("a")),
      live: { ok: true, request: liveRequest(1, sha("a")) },
    });
    expect(result).toMatchObject({
      action: "refuse",
      reason: "no-authoritative-inventory",
      environment_id: "wp-a272a6-1",
      requires_approval: false,
    });
  });

  test("refuses when the inventory cannot be read", async () => {
    const result = await planPreviewEnvironment({
      requested: requested(1, sha("a")),
      live: { ok: true, request: liveRequest(1, sha("a")) },
      inventory: {
        observe: () => Promise.reject(new Error("provider down")),
      },
    });
    expect(result).toMatchObject({
      action: "refuse",
      reason: "inventory-unreadable",
    });
  });

  test("tells unknown evidence apart from confirmed absence", async () => {
    const world = emptyWorld();
    integrationReady(world, 1, sha("a"));
    const name = desiredPreviewEnvironment(liveRequest(1, sha("a"))).resources
      .services.api;
    world.services.set(name, "unknown");
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "refuse",
      reason: "evidence-unknown",
      unknown: [{ component: "api", reason: "provider" }],
    });
    world.services.delete(name);
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      build_generation: "123",
      build_image: true,
      stale: [
        ...roles.map((component) => ({ component, reason: "absent" })),
        ...queueComponents.map((component) => ({
          component,
          reason: "absent",
        })),
      ],
    });
  });

  test.each([
    [
      "an absent build record",
      (observed: Observation) => ({ ...observed, builds: absent }),
    ],
    [
      "an unversioned build record",
      (observed: Observation) => ({
        ...observed,
        builds: present({ in_flight: [] }),
      }),
    ],
    [
      "an invalid build generation",
      (observed: Observation) => ({
        ...observed,
        builds: present({ generation: "0", in_flight: [] }),
      }),
    ],
    [
      "a missing entry",
      (observed: Observation) => ({ ...observed, builds: undefined }),
    ],
    [
      "a malformed entry",
      (observed: Observation) => ({
        ...observed,
        image: present({ tag: "x" }),
      }),
    ],
    [
      "an absent image carrying a value",
      (observed: Observation) => ({
        ...observed,
        image: { state: "absent", value: {} },
      }),
    ],
    [
      "a deployment ID wrapped in an array",
      (observed: Observation) => ({
        ...observed,
        frontend: present({
          deployment_id: ["dpl_example"],
          commit_sha: sha("a"),
          git_ref: "feat/pr-1",
          ready: true,
        }),
      }),
    ],
    [
      "an unrecognised state",
      (observed: Observation) => ({ ...observed, database: { state: "gone" } }),
    ],
  ])("treats %s as unknown", async (_name, corrupt) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const inventory = worldInventory(world);
    const result = await planPreviewEnvironment({
      requested: requested(1, sha("a")),
      live: { ok: true, request: liveRequest(1, sha("a")) },
      inventory: {
        observe: (desired) => corrupt(inventory.observe(desired)),
      },
    });
    expect(result).toMatchObject({
      action: "refuse",
      reason: "evidence-unknown",
    });
  });

  test.each([
    [
      "a service labelled for another PR",
      (world: World) => {
        service(world, 1, "api").labels[previewEnvironmentLabels.pr] = "2";
      },
      "api",
    ],
    [
      "a database the integration does not own",
      (world: World) => {
        const database = world.databases.get("preview/feat/pr-1");
        if (database) database.integration_owned = false;
      },
      "database",
    ],
    [
      "an image labelled for another environment",
      (world: World) => {
        const image = [...world.images.values()][0];
        if (image)
          image.labels[previewEnvironmentLabels.environment] = "wp-a272a6-2";
      },
      "image",
    ],
    [
      "a build of another environment",
      (world: World) => {
        world.builds.push({
          environment_id: "wp-a272a6-2",
          head_sha: sha("a"),
        });
      },
      "builds",
    ],
  ])("refuses foreign evidence: %s", async (_name, corrupt, component) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    corrupt(world);
    // The synthetic inventory filters builds by environment; report all.
    const inventory = worldInventory(world);
    const result = await planPreviewEnvironment({
      requested: requested(1, sha("a")),
      live: { ok: true, request: liveRequest(1, sha("a")) },
      inventory: {
        observe: (desired) => ({
          ...inventory.observe(desired),
          builds: present({ generation: "123", in_flight: world.builds }),
        }),
      },
    });
    expect(result).toMatchObject({
      action: "refuse",
      reason: "foreign-evidence",
    });
    expect(result.foreign).toContain(component);
  });

  test.each([
    [
      "an image whose commit label disagrees with its tag",
      (world: World) => {
        for (const image of world.images.values())
          image.labels[previewEnvironmentLabels.commit] = sha("b");
      },
    ],
    [
      "a service whose commit label disagrees with its revision",
      (world: World) => {
        service(world, 1, "tasks-worker").commit_sha = sha("b");
      },
    ],
    [
      "a Neon branch with another name",
      (world: World) => {
        const database = world.databases.get("preview/feat/pr-1");
        if (database) database.branch_name = "preview/other";
      },
    ],
    [
      "a deployment of another Git branch",
      (world: World) => {
        const deployment = world.deployments.get(`feat/pr-1@${sha("a")}`);
        if (deployment) deployment.git_ref = "feat/other";
      },
    ],
  ])("refuses inconsistent evidence: %s", async (_name, corrupt) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    corrupt(world);
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "refuse",
      reason: "inconsistent-evidence",
    });
  });
});

describe("reuse, wait and provision", () => {
  test("reuses only a verified ready environment bound to the head", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "reuse",
      reason: "ready",
      requires_approval: false,
      deployment_id: `dpl_1${sha("a").slice(0, 6)}`,
      database_branch_id: "br-pr-1",
      image_digest: digest("a"),
    });
  });

  test.each([
    [
      "not ready",
      (s: Service) => {
        s.ready = false;
      },
      "not-ready",
    ],
    [
      "on another image",
      (s: Service) => {
        s.image_digest = digest("9");
      },
      "other-image",
    ],
    [
      "bound to another deployment",
      (s: Service) => {
        s.deployment_id = "dpl_other";
      },
      "other-deployment",
    ],
    [
      "bound to another database",
      (s: Service) => {
        s.database_branch_id = "br-other";
      },
      "other-database",
    ],
    [
      "bound to another branch",
      (s: Service) => {
        s.branch_tag = "b-000000000000";
      },
      "other-branch",
    ],
  ])("never reuses a service %s", async (_name, change, reason) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    change(service(world, 1, "scheduler-worker"));
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      requires_approval: true,
      build_image: false,
      stale: [{ component: "scheduler-worker", reason }],
    });
  });

  test("builds nothing while a build of the same head is in flight", async () => {
    const world = emptyWorld();
    integrationReady(world, 1, sha("a"));
    world.builds.push({ environment_id: "wp-a272a6-1", head_sha: sha("a") });
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "build-in-flight",
      requires_approval: false,
    });
  });

  test("waits for an older head's build instead of racing it", async () => {
    const world = emptyWorld();
    integrationReady(world, 1, sha("b"));
    world.builds.push({ environment_id: "wp-a272a6-1", head_sha: sha("a") });
    expect(await plan(world, 1, sha("b"))).toMatchObject({
      action: "wait",
      reason: "stale-build-in-flight",
    });
  });

  test("waits for the integrations instead of creating their resources", async () => {
    const world = emptyWorld();
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "frontend-pending",
    });
    integrationReady(world, 1, sha("a"));
    world.databases.clear();
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "database-pending",
    });
    const deployment = world.deployments.get(`feat/pr-1@${sha("a")}`);
    if (deployment) deployment.ready = false;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "frontend-pending",
    });
  });

  test("deploys an existing image of the head without rebuilding it", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    world.services.clear();
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      build_image: false,
    });
  });
});

describe("concurrent PRs", () => {
  test("updates only the pushed PR and reads only its own resources", async () => {
    const world = emptyWorld();
    // Incompatible versions: different heads and images on two PRs.
    environmentReady(world, 1, sha("a"), digest("1"));
    environmentReady(world, 2, sha("b"), digest("2"));
    expect(await plan(world, 1, sha("a"))).toMatchObject({ action: "reuse" });
    expect(await plan(world, 2, sha("b"))).toMatchObject({ action: "reuse" });

    // A push to PR 1 only.
    integrationReady(world, 1, sha("c"));
    world.reads = [];
    const pushed = await plan(world, 1, sha("c"));
    expect(pushed).toMatchObject({
      action: "provision",
      build_image: true,
      stale: roles.map((component) => ({ component, reason: "other-commit" })),
    });
    const own = desiredPreviewEnvironment(liveRequest(1, sha("c")));
    const other = desiredPreviewEnvironment(liveRequest(2, sha("b")));
    expect(
      world.reads.some((name) => name.includes(other.environment_id))
    ).toBe(false);
    if (pushed.action === "provision") {
      expect(pushed.desired).toEqual(own);
    }
    expect(await plan(world, 2, sha("b"))).toMatchObject({ action: "reuse" });
  });

  test("never reuses another PR's environment for the same SHA", async () => {
    const world = emptyWorld();
    environmentReady(world, 2, sha("a"));
    integrationReady(world, 3, sha("a"));
    expect(await plan(world, 3, sha("a"))).toMatchObject({
      action: "provision",
      build_image: true,
      stale: [
        ...roles.map((component) => ({ component, reason: "absent" })),
        ...queueComponents.map((component) => ({
          component,
          reason: "absent",
        })),
      ],
    });
  });
});

describe("queue evidence", () => {
  test("reuses an exact environment while its own queues hold tasks", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    for (const topic of queueTopics) queue(world, 1, topic).pending = true;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "reuse",
      reason: "ready",
    });
  });

  test("waits for its own queues to drain before any change", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    queue(world, 1, "workspace-paid-fulfillment").pending = true;
    service(world, 1, "api").ready = false;
    const result = await plan(world, 1, sha("a"));
    expect(result).toMatchObject({
      action: "wait",
      reason: "queue-draining",
      requires_approval: false,
      pending: ["queue:workspace-paid-fulfillment"],
    });
    expect(result).not.toHaveProperty("desired");
    queue(world, 1, "workspace-paid-fulfillment").pending = false;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      stale: [{ component: "api", reason: "not-ready" }],
    });
  });

  test("provisions an explicitly absent queue and never reuses without it", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const name = desiredPreviewEnvironment(liveRequest(1, sha("a"))).resources
      .queues["workspace-late-payment-recovery"];
    world.queues.delete(name);
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      requires_approval: true,
      build_image: false,
      stale: [
        {
          component: "queue:workspace-late-payment-recovery",
          reason: "absent",
        },
      ],
    });
  });

  test("mixed partial presence waits while a present queue holds tasks", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const names = desiredPreviewEnvironment(liveRequest(1, sha("a"))).resources
      .queues;
    world.queues.delete(names["workspace-cache-invalidation"]);
    world.queues.delete(names["workspace-reservation-hold-cleanup"]);
    queue(world, 1, "workspace-email-automation-unit").pending = true;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "queue-draining",
      pending: ["queue:workspace-email-automation-unit"],
    });
    queue(world, 1, "workspace-email-automation-unit").pending = false;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "provision",
      stale: [
        { component: "queue:workspace-cache-invalidation", reason: "absent" },
        {
          component: "queue:workspace-reservation-hold-cleanup",
          reason: "absent",
        },
      ],
    });
  });

  test("an unknown queue refuses even when another is absent", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const names = desiredPreviewEnvironment(liveRequest(1, sha("a"))).resources
      .queues;
    world.queues.delete(names["workspace-cache-invalidation"]);
    world.queues.set(names["workspace-paid-fulfillment"], "unknown");
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "refuse",
      reason: "evidence-unknown",
      unknown: [
        { component: "queue:workspace-paid-fulfillment", reason: "provider" },
      ],
    });
  });

  test.each([
    [
      "no queue map",
      (observed: Observation) => ({ ...observed, queues: undefined }),
      [{ component: "queues", reason: "missing" }],
    ],
    [
      "a queue map as an array",
      (observed: Observation) => ({
        ...observed,
        queues: Object.values(observed.queues),
      }),
      [{ component: "queues", reason: "missing" }],
    ],
    [
      "a missing topic",
      (observed: Observation) => {
        const { "workspace-paid-fulfillment": _, ...queues } = observed.queues;
        return { ...observed, queues };
      },
      [{ component: "queue:workspace-paid-fulfillment", reason: "missing" }],
    ],
    [
      "an extra topic",
      (observed: Observation) => ({
        ...observed,
        queues: { ...observed.queues, "foreign-topic-secret": absent },
      }),
      [{ component: "queues", reason: "unexpected-topic" }],
    ],
    [
      "a queue with an extra field",
      (observed: Observation, world: World) =>
        withQueue(world, observed, { extra: 1 }),
      [{ component: "queue:workspace-paid-fulfillment", reason: "malformed" }],
    ],
    [
      "a queue with a field missing",
      (observed: Observation, world: World) =>
        withQueue(world, observed, { pending: undefined }),
      [{ component: "queue:workspace-paid-fulfillment", reason: "malformed" }],
    ],
    [
      "a queue whose pending flag is a string",
      (observed: Observation, world: World) =>
        withQueue(world, observed, { pending: "false" }),
      [{ component: "queue:workspace-paid-fulfillment", reason: "malformed" }],
    ],
    [
      "a queue name as a full resource path",
      (observed: Observation, world: World) =>
        withQueue(world, observed, {
          name: "projects/p/locations/l/queues/wp-a272a6-1-paid-fulfillment",
        }),
      [{ component: "queue:workspace-paid-fulfillment", reason: "malformed" }],
    ],
    [
      "an absent queue carrying a value",
      (observed: Observation) => ({
        ...observed,
        queues: {
          ...observed.queues,
          "workspace-paid-fulfillment": { state: "absent", value: {} },
        },
      }),
      [{ component: "queue:workspace-paid-fulfillment", reason: "malformed" }],
    ],
  ])("treats %s as unknown", async (_name, corrupt, unknown) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await planObserved(world, corrupt);
    expect(result).toMatchObject({
      action: "refuse",
      reason: "evidence-unknown",
      requires_approval: false,
    });
    expect(result.unknown).toEqual(unknown);
    expect(JSON.stringify(result)).not.toContain("foreign-topic-secret");
  });

  test.each([
    [
      "a queue of another PR",
      { name: "wp-a272a6-2-paid-fulfillment", environment_id: "wp-a272a6-2" },
    ],
    [
      "the shared sandbox queue",
      { name: "workspace-paid-fulfillment-preview" },
    ],
    ["a queue the environment does not own", { owned: false }],
  ])("refuses foreign queue evidence: %s", async (_name, change) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await planObserved(world, (observed) =>
      withQueue(world, observed, change)
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "foreign-evidence",
      foreign: ["queue:workspace-paid-fulfillment"],
    });
    expect(JSON.stringify(result)).not.toContain("wp-a272a6-2");
    expect(JSON.stringify(result)).not.toContain("-preview");
  });

  test("refuses an own queue labelled for another environment", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await planObserved(world, (observed) =>
      withQueue(world, observed, { environment_id: "wp-a272a6-2" })
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "inconsistent-evidence",
      inconsistent: ["queue:workspace-paid-fulfillment"],
    });
    expect(JSON.stringify(result)).not.toContain("wp-a272a6-2");
  });

  test.each([
    ["targets another worker", { target_safe: false }, "unsafe-target"],
    ["grants another invoker", { grants_safe: false }, "unsafe-grants"],
    ["is paused", { running: false }, "not-running"],
  ])("refuses an own queue that %s", async (_name, change, reason) => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    const result = await planObserved(world, (observed) =>
      withQueue(world, observed, { ...change, pending: true })
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "unsafe-evidence",
      requires_approval: false,
      unsafe: [{ component: "queue:workspace-paid-fulfillment", reason }],
    });
  });

  test("foreign services outrank unsafe queues, and unsafe queues outrank unknown builds", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    service(world, 1, "api").labels[previewEnvironmentLabels.pr] = "2";
    queue(world, 1, "workspace-paid-fulfillment").grants_safe = false;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "refuse",
      reason: "foreign-evidence",
      foreign: ["api"],
    });
    service(world, 1, "api").labels[previewEnvironmentLabels.pr] = "1";
    const result = await planObserved(world, (observed) => ({
      ...observed,
      builds: { state: "unknown", reason: "unreadable" },
    }));
    expect(result).toMatchObject({
      action: "refuse",
      reason: "unsafe-evidence",
    });
  });

  test("in-flight builds outrank draining queues", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"));
    integrationReady(world, 1, sha("b"));
    queue(world, 1, "workspace-paid-fulfillment").pending = true;
    world.builds.push({ environment_id: "wp-a272a6-1", head_sha: sha("a") });
    expect(await plan(world, 1, sha("b"))).toMatchObject({
      action: "wait",
      reason: "stale-build-in-flight",
    });
    world.builds = [];
    expect(await plan(world, 1, sha("b"))).toMatchObject({
      action: "wait",
      reason: "queue-draining",
    });
  });

  test("waits for the integrations before judging queues", async () => {
    const world = emptyWorld();
    queuesReady(world, 1);
    queue(world, 1, "workspace-paid-fulfillment").pending = true;
    expect(await plan(world, 1, sha("a"))).toMatchObject({
      action: "wait",
      reason: "frontend-pending",
    });
  });

  test("a push to one PR waits on only its own queues; the other PR still reuses", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("a"), digest("1"));
    environmentReady(world, 2, sha("b"), digest("2"));
    // The other PR's queues hold tasks; they never block PR 1.
    for (const topic of queueTopics) queue(world, 2, topic).pending = true;
    integrationReady(world, 1, sha("c"));
    world.reads = [];
    expect(await plan(world, 1, sha("c"))).toMatchObject({
      action: "provision",
      build_image: true,
      stale: roles.map((component) => ({ component, reason: "other-commit" })),
    });
    const other = desiredPreviewEnvironment(liveRequest(2, sha("b")));
    expect(
      world.reads.some((name) => name.includes(other.environment_id))
    ).toBe(false);
    expect(await plan(world, 2, sha("b"))).toMatchObject({ action: "reuse" });

    // PR 1's own tasks block its change until they drain.
    queue(world, 1, "workspace-cache-invalidation").pending = true;
    expect(await plan(world, 1, sha("c"))).toMatchObject({
      action: "wait",
      reason: "queue-draining",
      pending: ["queue:workspace-cache-invalidation"],
    });
  });

  test("a stale request stops before reading queues; an exact retry reuses", async () => {
    const world = emptyWorld();
    environmentReady(world, 1, sha("b"));
    queue(world, 1, "workspace-paid-fulfillment").pending = true;
    world.reads = [];
    const stale = await planPreviewEnvironment({
      requested: requested(1, sha("a")),
      live: { ok: true, request: liveRequest(1, sha("b")) },
      inventory: worldInventory(world),
    });
    expect(stale).toMatchObject({ action: "stop", reason: "head-moved" });
    expect(world.reads).toEqual([]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await plan(world, 1, sha("b"))).toMatchObject({
        action: "reuse",
        reason: "ready",
      });
    }
  });
});

/** A queue field change; `undefined` drops the field, `extra` adds one. */
type QueueChange = { readonly [K in keyof Queue | "extra"]?: unknown };

const withQueue = (
  world: World,
  observed: Observation,
  change: QueueChange,
  topic = "workspace-paid-fulfillment"
) => {
  const value = Object.fromEntries(
    Object.entries({ ...queue(world, 1, topic), ...change }).filter(
      ([, field]) => field !== undefined
    )
  );
  return {
    ...observed,
    queues: { ...observed.queues, [topic]: present(value) },
  };
};
