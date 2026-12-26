import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { changeFixture } = await import(
  new URL("./preview-change.test-utils.mjs", import.meta.url).href
);
const { readPreviewChangeBinding } = await previewAction(
  "preview-change-binding"
);
const { inspectPreviewDrain } = await previewAction("closure-controller");

test("a push keeps the original approval while the new review attests to the same database", async () => {
  const { prepared } = changeFixture();
  const {
    previous,
    desired,
    decision,
    input,
    approval,
    readLedger,
    ledger,
    writes,
    held,
  } = await prepared();
  const { credentials, request, neonProjectId } = input;
  const evidence = await readPreviewChangeBinding({
    desired,
    approval,
    credentials,
    request,
    neonProjectId,
  });
  expect(evidence?.previous).toEqual(previous);
  expect(evidence?.nextApproval).toEqual(decision.approval);
  expect(evidence?.previousBinding.database_endpoint).toEqual(
    evidence?.nextBinding.database_endpoint
  );
  expect((await inspectPreviewDrain(input)).state).toBe("unknown");
  expect(await readLedger()).toEqual(ledger);
  expect(writes).toEqual([]);
  expect(held).toEqual([]);
}, 60000);

const {
  withdrawSupersededFrontend,
  closeSupersededApi,
  retireSupersededQueue,
  inspectSupersededPreview,
} = await import(new URL("./change-preview-head.mjs", import.meta.url).href);
const { previewQueueTopics } = await import(
  "@deskohub/workspace-cloud-run/preview-environment"
);
const { queueName } = await previewAction("queue.test-utils");

test("preserves the approved workers until all outstanding tasks for the outgoing head finish", async () => {
  const { mock, prepared } = changeFixture();
  const {
    previous,
    desired,
    decision,
    input,
    approval,
    approvals,
    stops,
    writes,
    readLedger,
    ledger,
  } = await prepared();
  const backlog = mock.sandbox.queues.tasks;
  const name = queueName(previous, previewQueueTopics[0]);
  backlog.set(name, { tasks: [{}] });
  expect((await closeSupersededApi(input)).state).toBe("unknown");
  expect(writes).toEqual([]);
  expect(await withdrawSupersededFrontend(input)).toEqual({
    state: "frontend-withdrawn",
  });
  expect((await withdrawSupersededFrontend(input)).state).toBe("unknown");
  expect(await closeSupersededApi(input)).toEqual({ state: "api-closed" });
  expect(stops).toHaveLength(0);
  expect(await retireSupersededQueue(input)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  expect(writes).toHaveLength(2);
  expect(await readLedger()).toEqual(ledger);
  backlog.delete(name);
  for (const topic of previewQueueTopics) {
    expect((await inspectSupersededPreview(input)).state).toBe("wait");
    expect(await retireSupersededQueue(input)).toEqual({
      state: "enqueue-revoked",
      topic,
    });
  }
  expect(writes).toHaveLength(2 + previewQueueTopics.length);
  const completed = {
    state: "previous-drained",
    environment_id: desired.environment_id,
    head_sha: desired.version.head_sha,
    previous_head_sha: previous.version.head_sha,
  };
  expect(await inspectSupersededPreview(input)).toEqual(completed);
  expect(await retireSupersededQueue(input)).toEqual(completed);
  expect(await readLedger()).toEqual(ledger);
  expect(writes).toHaveLength(2 + previewQueueTopics.length);
  expect(approvals.length).toBeGreaterThan(2 + previewQueueTopics.length);
  expect(stops.length).toBeGreaterThan(previewQueueTopics.length);
  for (const proof of [...approvals, ...stops]) {
    expect(proof).toMatchObject({
      environment_id: desired.environment_id,
      head_sha: desired.version.head_sha,
      deployment_id: decision.approval.vercel_deployment_id,
      previous_head_sha: previous.version.head_sha,
      previous_deployment_id: approval.vercel_deployment_id,
      approval_generation: ledger.generation,
    });
  }
}, 90000);

test("neither an older review nor a newer demand can approve a transition between other heads", async () => {
  const { prepared, suite, mock } = changeFixture();
  const current = await prepared();
  const { pr, input, decision, review, run, writes, held } = current;
  const before = structuredClone(mock.storage.objects);
  const refused = async (change: Partial<typeof input> = {}) => {
    const result = await withdrawSupersededFrontend({ ...input, ...change });
    expect(result.state).toBe("unknown");
    expect(Object.keys(result).sort()).toEqual(["reason", "state"]);
    expect(writes).toEqual([]);
    expect(held).toEqual([]);
    expect(mock.storage.objects).toEqual(before);
  };
  const expected = JSON.parse(input.output).comment;
  review("approved");
  await refused();
  review(`${expected} `);
  await refused();
  review(expected);
  for (const change of [
    { output: undefined },
    { output: `${input.output} ` },
    { request: undefined },
    { readPr: undefined },
    { authorizeChange: undefined },
    { authorizeChange: async () => 1 },
    {
      authorizeChange: async () => {
        throw new Error("untrusted detail");
      },
    },
    { sandboxAccessToken: input.approvalAccessToken },
    { approvalAccessToken: undefined },
    { connectCoordinator: undefined },
    { neonProjectId: "another-project" },
    { requested: run.options.requested },
    { env: run.options.env },
    { env: { ...input.env, GITHUB_RUN_ATTEMPT: "2" } },
    { env: { ...input.env, GITHUB_REF_PROTECTED: "false" } },
    { env: { ...input.env, WORKSPACE_PREVIEW_MODE: "" } },
  ])
    await refused(change);
  pr.head.sha = "c".repeat(40);
  await refused();
  pr.head.sha = decision.approval.head_sha;
  const body = pr.body;
  pr.body = "## E2E flows\n- none\n";
  await refused();
  pr.body = body;
  run.lease.acquired = false;
  await refused();
  run.lease.acquired = true;
  suite.approvals[0].head_sha = decision.approval.head_sha;
  await refused();
  suite.approvals[0].head_sha = current.previous.version.head_sha;
  const approved = suite.world.deployments.get(
    current.approval.vercel_deployment_id
  );
  approved.readyState = "ERROR";
  await refused();
  approved.readyState = "READY";
  const next = suite.world.deployments.get(
    decision.approval.vercel_deployment_id
  );
  next.readyState = "BUILDING";
  await refused();
  next.readyState = "READY";
  expect(await withdrawSupersededFrontend(input)).toEqual({
    state: "frontend-withdrawn",
  });
}, 60000);

test("changes on one of two same-head PRs never borrow the other one's review, approval or task queue", async () => {
  const { publish, change, mock } = changeFixture();
  const runs = await Promise.all([publish(1), publish(2)]);
  const [a, b] = await Promise.all(runs.map((run) => change(run)));
  expect(a.desired.version.head_sha).toBe(b.desired.version.head_sha);
  expect(a.previous.version.head_sha).toBe(b.previous.version.head_sha);
  const original = structuredClone(mock.storage.objects);
  expect(
    (await withdrawSupersededFrontend({ ...a.input, output: b.input.output }))
      .state
  ).toBe("unknown");
  expect(
    (await withdrawSupersededFrontend({ ...b.input, env: a.input.env })).state
  ).toBe("unknown");
  expect(mock.storage.objects).toEqual(original);
  const { pr } = b;
  b.interventions.authorize = () => {
    pr.head.sha = "c".repeat(40);
    return true;
  };
  const result = await Promise.all([
    withdrawSupersededFrontend(a.input),
    withdrawSupersededFrontend(b.input),
  ]);
  expect(result.map((r) => r.state)).toEqual(["frontend-withdrawn", "unknown"]);
  expect(await closeSupersededApi(a.input)).toEqual({ state: "api-closed" });
  const name = queueName(b.previous, previewQueueTopics[0]);
  mock.sandbox.queues.tasks.set(name, { tasks: [{}] });
  expect(await retireSupersededQueue(a.input)).toEqual({
    state: "enqueue-revoked",
    topic: previewQueueTopics[0],
  });
  expect(mock.sandbox.queues.tasks.get(name)).toEqual({ tasks: [{}] });
  for (const [key, value] of original) {
    if (String(key).startsWith(b.run.prefix))
      expect(mock.storage.objects.get(key)).toEqual(value);
  }
  expect(b.writes).toEqual([]);
  expect(b.held).toEqual([]);
  expect(await a.readLedger()).toEqual(a.ledger);
}, 90000);

test("a fresh publisher stop, both approvals and the original lease remain necessary under Alchemy's lease", async () => {
  const { prepared } = changeFixture();
  const current = await prepared();
  const { run, input, interventions, writes, held } = current;
  expect((await withdrawSupersededFrontend(input)).state).toBe(
    "frontend-withdrawn"
  );
  expect((await closeSupersededApi(input)).state).toBe("api-closed");
  writes.length = 0;
  held.length = 0;
  for (const verifyPublishersStopped of [
    undefined,
    async () => false,
    async () => ({}),
    async () => {
      throw new Error("private");
    },
  ]) {
    expect(
      (await retireSupersededQueue({ ...input, verifyPublishersStopped })).state
    ).toBe("unknown");
  }
  expect(held).toEqual([]);
  let stopped = true;
  interventions.stopped = () => stopped;
  interventions.request = (url: URL) => {
    if (
      held.some(
        (key: string) => key?.endsWith(".json") && key.includes("Enqueuer")
      ) &&
      url.hostname === "api.github.com" &&
      url.pathname.endsWith("/approvals")
    )
      stopped = false;
  };
  expect((await retireSupersededQueue(input)).state).toBe("unknown");
  expect(stopped).toBe(false);
  expect(writes).toEqual([]);
  expect(held.some((key: string) => key.startsWith(run.prefix))).toBe(true);
  stopped = true;
  interventions.request = undefined;
  expect((await retireSupersededQueue(input)).state).toBe("unknown");
  expect(writes).toEqual([]);
}, 60000);

test("the final drain blocks a push before the serving frontend loses its grant", async () => {
  const { drainReceiptKey, drainConfirmationKey } =
    await previewAction("drain-record");
  const { input, interventions, writes, held, previous, desired } =
    await changeFixture().prepared();
  expect(previous.environment_id).toBe(desired.environment_id);
  for (const key of [drainReceiptKey, drainConfirmationKey]) {
    const name = key(previous.environment_id);
    let read = false;
    interventions.request = (url: URL) => {
      if (
        url.searchParams.get("prefix") === name &&
        url.searchParams.has("softDeleted")
      ) {
        read = true;
        return Response.json({
          items: [
            { name, generation: "801", bucket: url.pathname.split("/").at(-2) },
          ],
        });
      }
      return undefined;
    };
    expect((await withdrawSupersededFrontend(input)).state).toBe("unknown");
    expect(read).toBe(true);
    expect(writes).toEqual([]);
    expect(held).toEqual([]);
  }
}, 30000);
