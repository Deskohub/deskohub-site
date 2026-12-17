import { expect, test } from "bun:test";
import {
  previewClosedServiceLogicalIds,
  previewFoundationLogicalIds,
  previewPublishingLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { publishForDrain, stopForDrain } = await import(
  new URL("./preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { createQueueGrantController } =
  await previewAction("closure-controller");
const { queueName } = await previewAction("queue.test-utils");

const stageIds = [
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
  ...previewPublishingLogicalIds,
].sort();
const first = previewQueueTopics[0];
const ready = async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  await publishForDrain(run);
  await stopForDrain(run);
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [];
  const start = mock.writes.length;
  const options = { ...run.options, verifyPublishersStopped: async () => true };
  const prepare = async (changed = {}) => {
    const controller = createQueueGrantController({ ...options, ...changed });
    const plan = await controller.planQueueGrantRemoval();
    expect(plan.state).toBe("planned");
    const verified = await controller.recheckQueueGrantRemoval(plan);
    expect(verified.state).toBe("verified");
    return { controller, verified };
  };
  return { mock, suite, pr, run, start, prepare };
};

test("a protected drain consumes the exact target once and pins all service rows even after demand is withdrawn", async () => {
  const { run, prepare, mock, start } = await ready();
  type PublisherStop = {
    environment_id: string;
    head_sha: string;
    deployment_id: string;
  };
  const stops: PublisherStop[] = [];
  const { controller, verified } = await prepare({
    verifyPublishersStopped: async (target: PublisherStop) => {
      stops.push(target);
      return true;
    },
  });
  const begin = (target: typeof verified) =>
    controller.prepareQueueRetirement(target);
  expect((await begin(structuredClone(verified))).state).toBe("unknown");
  const [step, repeated] = await Promise.all([
    begin(verified),
    begin(verified),
  ]);
  expect(repeated.state).toBe("unknown");
  expect(step.state).toBe("prepared");
  expect(step.publishing).toEqual(previewQueueTopics);
  expect(Object.keys(step.generations).sort()).toEqual(stageIds);
  expect(step.policyEtag).toBe(verified.target.policy_etag);
  expect(step.bindings.rollout.environment_id).toBe(run.desired.environment_id);
  expect(step.bindings.database.version).toBe("1");
  expect(stops).toContainEqual({
    environment_id: run.desired.environment_id,
    head_sha: run.desired.version.head_sha,
    deployment_id: step.bindings.rollout.deployment_id,
  });
  expect((await controller.verifyQueueGrantRemoval(verified)).state).toBe(
    "unknown"
  );
  expect(await step.authorize()).toBe(true);
  expect(await step.authorize()).toBe(false);
  expect(mock.writes).toHaveLength(start);
}, 15000);

test("no stop check or a doubtful one cannot authorize a quiet queue", async () => {
  const { prepare, mock, start } = await ready();
  for (const verifyPublishersStopped of [
    undefined,
    true,
    async () => false,
    async () => "yes",
    async () => {
      throw new Error("private source");
    },
  ]) {
    const { controller, verified } = await prepare({ verifyPublishersStopped });
    const result = await controller.prepareQueueRetirement(verified);
    expect(result.state).toBe("unknown");
    expect(JSON.stringify(result)).not.toContain("private");
  }
  expect(mock.writes).toHaveLength(start);
}, 15000);

test("fresh empty queues cannot hide a new task, lost publisher stop or lost authority at the policy change", async () => {
  const { run, mock, start, prepare, pr } = await ready();
  const tasks = mock.sandbox.queues.tasks;
  const name = queueName(run.desired, first);
  for (const why of [
    "work",
    "stop",
    "lease",
    "head",
    "single branch",
    "policy",
  ]) {
    let stopped = true;
    const { controller, verified } = await prepare({
      verifyPublishersStopped: async () => stopped,
    });
    const step = await controller.prepareQueueRetirement(verified);
    expect(step.state).toBe("prepared");
    const policy = mock.sandbox.queues.queuePolicies.get(name);
    const original = policy.etag;
    const head = pr.head.sha;
    const previous = tasks.get(name);
    if (why === "work") tasks.set(name, { tasks: [{}] });
    if (why === "stop") stopped = false;
    if (why === "lease") run.lease.acquired = false;
    if (why === "head") pr.head.sha = "b".repeat(40);
    if (why === "single branch") pr.state = "closed";
    if (why === "policy") policy.etag = "CQo=";
    expect(await step.authorize()).toBe(false);
    stopped = true;
    run.lease.acquired = true;
    pr.head.sha = head;
    pr.state = "open";
    policy.etag = original;
    if (previous) tasks.set(name, previous);
    else tasks.delete(name);
    expect(await step.authorize()).toBe(false);
  }
  expect(mock.writes).toHaveLength(start);
}, 15000);
