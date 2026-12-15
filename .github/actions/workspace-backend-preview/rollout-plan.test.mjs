import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewRollout } from "./rollout-plan.mjs";
import { repositoryId } from "./target.mjs";

// A synthetic sandbox. Every value is a stub; nothing reaches a provider.
const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;
const roles = ["api", "tasks-worker", "scheduler-worker"];
const present = (value) => ({ state: "present", value });
const absent = { state: "absent" };

const liveRequest = (pr, headSha) => ({
  schema: "workspace-preview-request/v1",
  request_id: `pr-${pr}-${headSha}`,
  environment_key: `pr-${pr}`,
  repository_id: repositoryId,
  pr_number: pr,
  head_sha: headSha,
  head_ref: `feat/pr-${pr}`,
  base_ref: "main",
  demand: "preview-and-e2e",
  flows: "admin",
  run_e2e: true,
});

const input = (pr, headSha, inventory) => {
  const request = liveRequest(pr, headSha);
  return {
    requested: { ...request, environment: desiredPreviewEnvironment(request) },
    live: { ok: true, request },
    inventory,
  };
};

const deploymentFor = (pr) => `dpl_pr${pr}`;
const branchFor = (pr) => `br-pr-${pr}`;

/** One environment's resources, all ready at the head unless overridden. */
const observation = (pr, headSha, overrides = {}) => {
  const desired = desiredPreviewEnvironment(liveRequest(pr, headSha));
  const imageDigest = digest(String(pr % 10));
  const service = (role) => present({
    name: desired.resources.services[role],
    ready: true,
    labels: { ...desired.resources.labels, [previewEnvironmentLabels.commit]: headSha },
    commit_sha: headSha,
    image_digest: imageDigest,
    deployment_id: deploymentFor(pr),
    database_branch_id: branchFor(pr),
    branch_tag: desired.branch.backend_branch_tag,
  });
  const queue = (topic) => present({
    name: desired.resources.queues[topic],
    environment_id: desired.environment_id,
    owned: true,
    target_safe: true,
    grants_safe: true,
    running: true,
    pending: false,
  });
  return {
    frontend: present({
      deployment_id: deploymentFor(pr),
      git_ref: desired.branch.vercel_git_branch,
      commit_sha: headSha,
      ready: true,
    }),
    database: present({
      branch_id: branchFor(pr),
      branch_name: desired.branch.neon_branch_name,
      integration_owned: true,
    }),
    image: present({
      tag: desired.version.image_tag,
      digest: imageDigest,
      labels: { ...desired.resources.labels, [previewEnvironmentLabels.commit]: headSha },
    }),
    builds: present({ generation: "42", in_flight: [] }),
    services: Object.fromEntries(roles.map((role) => [role, service(role)])),
    queues: Object.fromEntries(Object.keys(desired.resources.queues).map((topic) => [topic, queue(topic)])),
    ...overrides,
  };
};

const inventoryOf = (observed) => {
  const calls = [];
  return {
    calls,
    observe: (desired) => {
      calls.push(desired.environment_id);
      return typeof observed === "function" ? observed(desired) : observed;
    },
  };
};

const pr = 41;
const head = sha("a");
const desired = desiredPreviewEnvironment(liveRequest(pr, head));
const topics = Object.keys(desired.resources.queues);

describe("planPreviewRollout", () => {
  test("reuses a ready environment with nothing to change", async () => {
    const inventory = inventoryOf(observation(pr, head));
    const plan = await planPreviewRollout(input(pr, head, inventory));
    assert.deepEqual(plan, {
      state: "planned",
      action: "reuse",
      environment_id: desired.environment_id,
      head_sha: head,
      build_generation: "42",
      deployment_id: deploymentFor(pr),
      database_branch_id: branchFor(pr),
      image_digest: digest("1"),
      image: `${desired.resources.image_repository}@${digest("1")}`,
      services: [],
      queues: [],
    });
    assert.deepEqual(inventory.calls, [desired.environment_id]);
  });

  test("lists stale services and missing queues in a fixed order", async () => {
    const base = observation(pr, head);
    const { services } = observation(pr, sha("b"));
    const observed = {
      ...base,
      services: { ...services, api: absent, "scheduler-worker": base.services["scheduler-worker"] },
      queues: { ...base.queues, [topics[3]]: absent, [topics[0]]: absent },
    };
    const plan = await planPreviewRollout(input(pr, head, inventoryOf(observed)));
    assert.equal(plan.state, "planned");
    assert.equal(plan.action, "provision");
    assert.deepEqual(plan.services, [
      { role: "api", name: desired.resources.services.api, change: "create" },
      { role: "tasks-worker", name: desired.resources.services["tasks-worker"], change: "update" },
    ]);
    assert.deepEqual(plan.queues, [
      { topic: topics[0], name: desired.resources.queues[topics[0]], change: "create" },
      { topic: topics[3], name: desired.resources.queues[topics[3]], change: "create" },
    ]);
    assert.equal(plan.image, `${desired.resources.image_repository}@${digest("1")}`);
    assert.deepEqual(Object.keys(plan).sort(), [
      "action", "build_generation", "database_branch_id", "deployment_id", "environment_id",
      "head_sha", "image", "image_digest", "queues", "services", "state",
    ]);
  });

  test("never takes names from the candidate request or the observation", async () => {
    const base = observation(pr, head);
    const tampered = input(pr, head, inventoryOf({ ...base, services: { ...base.services, api: absent } }));
    tampered.requested.environment = {
      ...tampered.requested.environment,
      resources: { ...tampered.requested.environment.resources, image_repository: "evil/repo" },
    };
    assert.deepEqual(await planPreviewRollout(tampered), { state: "refused", reason: "identity-mismatch" });
  });

  test("keeps concurrent PRs apart", async () => {
    const other = 77;
    const otherHead = sha("c");
    const world = {
      [desired.environment_id]: { ...observation(pr, head), services: { ...observation(pr, head).services, api: absent } },
      [desiredPreviewEnvironment(liveRequest(other, otherHead)).environment_id]: observation(other, otherHead),
    };
    const inventory = inventoryOf((target) => world[target.environment_id]);
    const [first, second] = await Promise.all([
      planPreviewRollout(input(pr, head, inventory)),
      planPreviewRollout(input(other, otherHead, inventory)),
    ]);
    assert.equal(first.action, "provision");
    assert.deepEqual(first.services.map((service) => service.role), ["api"]);
    assert.equal(first.deployment_id, deploymentFor(pr));
    assert.equal(second.action, "reuse");
    assert.equal(second.deployment_id, deploymentFor(other));
    assert.equal(second.image_digest, digest("7"));
    assert.notEqual(first.environment_id, second.environment_id);
  });

  test("refuses another PR's in-flight build as foreign", async () => {
    const observed = observation(pr, head, {
      builds: present({ generation: "42", in_flight: [{ environment_id: "wbp-other-9", head_sha: head }] }),
    });
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(observed))),
      { state: "refused", reason: "foreign-evidence" });
  });

  test("refuses while a stale build is in flight", async () => {
    const observed = observation(pr, head, {
      builds: present({ generation: "42", in_flight: [{ environment_id: desired.environment_id, head_sha: sha("b") }] }),
    });
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(observed))),
      { state: "refused", reason: "stale-build-in-flight" });
  });

  test("refuses to change services while queues hold pending tasks", async () => {
    const base = observation(pr, head);
    const observed = {
      ...base,
      services: { ...base.services, api: absent },
      queues: { ...base.queues, [topics[1]]: present({ ...base.queues[topics[1]].value, pending: true }) },
    };
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(observed))),
      { state: "refused", reason: "queue-draining" });
  });

  test("requires an image before a rollout that needs one", async () => {
    const base = observation(pr, head);
    const observed = { ...base, image: absent, services: { ...base.services, api: absent } };
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(observed))),
      { state: "refused", reason: "image-required" });
  });

  test("refuses malformed, unreadable or missing inventories", async () => {
    const malformed = observation(pr, head, { image: present({ tag: "x", digest: "sha256:bad", labels: {} }) });
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(malformed))),
      { state: "refused", reason: "evidence-unknown" });
    const throwing = { observe: () => { throw new Error("secret provider detail"); } };
    assert.deepEqual(await planPreviewRollout(input(pr, head, throwing)),
      { state: "refused", reason: "inventory-unreadable" });
    const uncloneable = { observe: () => ({ ...observation(pr, head), hook: () => {} }) };
    assert.deepEqual(await planPreviewRollout(input(pr, head, uncloneable)),
      { state: "refused", reason: "inventory-unreadable" });
    assert.deepEqual(await planPreviewRollout(input(pr, head, undefined)),
      { state: "refused", reason: "no-authoritative-inventory" });
    assert.deepEqual(await planPreviewRollout({ requested: null, live: null }),
      { state: "refused", reason: "request-invalid" });
    assert.deepEqual(await planPreviewRollout(null), { state: "refused", reason: "plan-unverified" });
    assert.deepEqual(await planPreviewRollout(),
      { state: "refused", reason: "request-invalid" });
  });

  test("passes through wait and stop reasons as refusals", async () => {
    const notReady = observation(pr, head, {
      frontend: present({ deployment_id: deploymentFor(pr), git_ref: desired.branch.vercel_git_branch, commit_sha: head, ready: false }),
    });
    assert.deepEqual(await planPreviewRollout(input(pr, head, inventoryOf(notReady))),
      { state: "refused", reason: "frontend-pending" });
    const moved = input(pr, head, inventoryOf(observation(pr, head)));
    moved.live = { ok: true, request: liveRequest(pr, sha("b")) };
    assert.deepEqual(await planPreviewRollout(moved), { state: "refused", reason: "head-moved" });
  });

  test("keeps its own copy of the environment the inventory was asked about", async () => {
    const inventory = {
      observe: (target) => {
        target.resources.image_repository = "elsewhere/repo";
        target.resources.services.api = "foreign-api";
        return observation(pr, head, { services: { ...observation(pr, head).services, api: absent } });
      },
    };
    const plan = await planPreviewRollout(input(pr, head, inventory));
    assert.equal(plan.image, `${desired.resources.image_repository}@${digest("1")}`);
    assert.deepEqual(plan.services, [{ role: "api", name: desired.resources.services.api, change: "create" }]);
  });
});
