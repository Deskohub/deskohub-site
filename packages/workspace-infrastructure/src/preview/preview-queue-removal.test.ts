import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { drainFixture } = await import(
  new URL("./preview-drain.test-utils.mjs", import.meta.url).href
);
const { recordPreviewDrain, verifyClosedPreviewDrain } =
  await previewAction("drain-controller");
const { sampleClosedDrain } = await previewAction("closure-controller");
const { closedDrainScope } = await previewAction("queue-retirement-controller");
const {
  closedDrainTarget,
  readPostDrainStage,
  livePostDrainStage,
  afterQueueRemoval,
} = await previewAction("queue-retirement-inventory");
const { queueName } = await previewAction("queue.test-utils");

test("only the exact queue rows may disappear after a verified drain", async () => {
  const { mock, forPr } = drainFixture();
  const current = forPr(1);
  await current.drain();
  expect(await recordPreviewDrain(current.options)).toEqual({
    state: "drain-recorded",
  });
  current.close();
  const { options, desired, run } = current;
  const snapshot = await sampleClosedDrain(options);
  const scope = closedDrainScope(options, snapshot);
  const target = await closedDrainTarget(scope, snapshot.build);
  const live = mock.sandbox.queues;
  const observe = async (from: number) =>
    readPostDrainStage(
      scope.reader,
      target,
      await sampleClosedDrain(options),
      previewQueueTopics.slice(from)
    );
  const initial = await observe(0);
  expect(initial).toBeDefined();
  let before = initial;
  for (const [index, topic] of previewQueueTopics.entries()) {
    const name = queueName(desired, topic);
    const key = `${run.prefix}${previewQueueLogicalIds[topic]}.json`;
    const row = mock.storage.objects.get(key);
    const queue = live.queues.get(name);
    const policy = live.queuePolicies.get(name);
    expect(row).toBeDefined();
    expect(queue).toBeDefined();
    const next = afterQueueRemoval(before, topic);
    expect(next).toBeDefined();
    expect(await observe(index + 1)).toBeUndefined();
    expect(await livePostDrainStage(scope.reader, target, before)).toBe(true);
    expect(await livePostDrainStage(scope.reader, target, next)).toBe(false);
    mock.storage.objects.delete(key);
    expect(await observe(index + 1)).toBeUndefined();
    live.queues.delete(name);
    mock.resources.delete(name);
    live.queuePolicies.delete(name);
    expect(await observe(index)).toBeUndefined();
    expect(await observe(index + 1)).toEqual(next);
    expect(await livePostDrainStage(scope.reader, target, next)).toBe(true);
    expect(await livePostDrainStage(scope.reader, target, before)).toBe(false);
    mock.storage.objects.set(key, row);
    expect(await observe(index + 1)).toBeUndefined();
    mock.storage.objects.delete(key);
    live.queues.set(name, queue);
    mock.resources.set(name, queue);
    live.queuePolicies.set(name, policy);
    expect(await livePostDrainStage(scope.reader, target, next)).toBe(false);
    live.queues.delete(name);
    mock.resources.delete(name);
    live.queuePolicies.delete(name);
    expect((await verifyClosedPreviewDrain(options)).state).toBe("unknown");
    before = next;
  }
  const delivery = previewDeliverySteps.flatMap(({ rows }) =>
    rows.map(({ logicalId }) => logicalId)
  );
  expect(delivery).toHaveLength(19);
  expect(Object.keys(before.generations).sort()).toEqual(delivery.toSorted());
  for (const id of delivery) {
    expect(before.generations[id]).toBe(initial.generations[id]);
  }
  const worker = `${run.prefix}${previewServiceInvokerLogicalIds["tasks-worker"]}.json`;
  mock.storage.objects.delete(worker);
  expect(await observe(previewQueueTopics.length)).toBeUndefined();
}, 45000);

const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { applyQueueRemoval } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);
test("Alchemy removes precisely the first surviving queue after its deleting marker and the exact missing readback", async () => {
  const { mock, closed } = queueRemovalFixture();
  const current = await closed();
  for (const [index, topic] of previewQueueTopics.entries()) {
    const { input, stage } = await current.inspect(index);
    const next = afterQueueRemoval(stage, topic);
    const key = current.row(topic);
    const original = mock.storage.objects.get(key);
    let authorized = 0;
    let checked = 0;
    const authorize = async (owned: () => Promise<boolean>) => {
      const marker = mock.storage.objects.get(key);
      expect(JSON.parse(marker.text)).toEqual({
        ...JSON.parse(original.text),
        status: "deleting",
      });
      expect(marker.generation).not.toBe(original.generation);
      expect(await owned()).toBe(true);
      authorized++;
      return true;
    };
    expect(
      await applyQueueRemoval({
        ...input,
        policyEtag: stage.progress[topic].etag,
        authorize,
        recheck: () => ++checked === 1 && authorized === 1,
      })
    ).toEqual({ generations: next.generations });
    expect(authorized).toBe(1);
    expect(checked).toBe(1);
    expect(current.removed).toEqual(previewQueueTopics.slice(0, index + 1));
    expect((await current.inspect(index + 1)).stage).toEqual(next);
    expect(mock.storage.objects.has(key)).toBe(false);
  }
  expect(mock.storage.objects.has(`${current.run.prefix}__lease__.json`)).toBe(
    false
  );
}, 45000);

test("the removal plan refuses changed queue identity, a retained queue and a changed survivor before marking anything", async () => {
  const { closed, mock } = queueRemovalFixture();
  const current = await closed();
  const topic = "workspace-cache-invalidation";
  const later = "workspace-email-automation-unit";
  const { input, stage } = await current.inspect();
  const key = current.row(topic);
  const original = mock.storage.objects.get(key);
  const receipt = JSON.parse(original.text);
  const laterRow = JSON.parse(
    mock.storage.objects.get(current.row(later)).text
  );
  const attempts: string[] = [];
  const authorize = () => {
    attempts.push("authorize");
    return true;
  };
  const plan = {
    ...input,
    policyEtag: stage.progress[topic].etag,
    authorize,
    recheck: () => true,
  };
  const sent: string[] = [];
  current.hooks.intercept = (url: URL, init: RequestInit) => {
    if (
      init.method === "POST" &&
      !url.searchParams.get("name")?.endsWith("__lease__.json")
    )
      sent.push(url.host);
  };
  for (const invalid of [
    { remaining: [] },
    { remaining: [later] },
    { remaining: previewQueueTopics.slice(1) },
    {
      bindings: {
        ...plan.bindings,
        database: { ...plan.bindings.database, version: "2" },
      },
    },
    { policyEtag: "unverified" },
    { authorize: undefined },
    { recheck: undefined },
    {
      generations: {
        ...plan.generations,
        [previewQueueLogicalIds[later]]: "34801",
      },
    },
  ]) {
    expect(await applyQueueRemoval({ ...plan, ...invalid })).toBeUndefined();
  }
  for (const change of [
    { status: "creating" },
    { status: "updated" },
    { removalPolicy: "retain" },
    { attr: undefined },
    { attr: null },
    { props: laterRow.props },
    { attr: laterRow.attr },
    { attr: { ...receipt.attr, project: "other-project" } },
    { attr: { ...receipt.attr, location: "us-east1" } },
    { attr: { ...receipt.attr, state: "PAUSED" } },
    { attr: { ...receipt.attr, name: laterRow.attr.name } },
    { attr: { ...receipt.attr, queueId: laterRow.attr.queueId } },
    { downstream: [previewQueueLogicalIds[later]] },
    { bindings: [{}] },
    { resourceType: "Other.Type" },
  ]) {
    mock.storage.objects.set(key, {
      ...original,
      text: JSON.stringify({ ...receipt, ...change }),
    });
    expect(await applyQueueRemoval(plan)).toBeUndefined();
  }
  mock.storage.objects.set(key, original);
  const other = mock.storage.objects.get(current.row(later));
  mock.storage.objects.set(current.row(later), {
    ...other,
    text: JSON.stringify({ ...laterRow, props: receipt.props }),
  });
  expect(await applyQueueRemoval(plan)).toBeUndefined();
  expect(attempts).toEqual([]);
  expect(sent).toEqual([]);
  expect(current.removed).toEqual([]);
  expect(mock.storage.objects.get(key)).toEqual(original);
}, 30000);

test("a callback claiming success cannot drop the row while the selected queue still exists", async () => {
  const { closed, mock } = queueRemovalFixture();
  const current = await closed();
  const { applyQueueRemovalPlan } = await import(
    new URL("./preview-queue-removal.ts", import.meta.url).href
  );
  const { input, stage } = await current.inspect();
  const topic = "workspace-cache-invalidation";
  let calls = 0;
  const remove = async () => {
    calls++;
    return true;
  };
  expect(
    await applyQueueRemovalPlan({
      ...input,
      remove,
      policyEtag: stage.progress[topic].etag,
    })
  ).toBeUndefined();
  expect(calls).toBe(1);
  expect(current.removed).toEqual([]);
  expect(
    JSON.parse(mock.storage.objects.get(current.row(topic)).text).status
  ).toBe("deleting");
}, 30000);
