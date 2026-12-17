import { expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewDeliveryStep,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { applyDeliveryRetirement } from "./preview-delivery-retirement";
import { previewAction } from "./preview-environment.test-utils";

const { afterQueues } = await import(
  new URL("./delivery-progress.test-utils.mjs", import.meta.url).href
);
const {
  readDeliveryStage,
  expectedDelivery,
  liveDeliveryStage,
  deliveryTarget,
} = await previewAction("delivery-inventory");

test("the first delivery inspection must exactly reproduce the last queue result", async () => {
  const { scope, stage, target, snapshot, progress, input } =
    await afterQueues();
  const stepId = "tasks-worker-invoker";
  const id = previewServiceInvokerLogicalIds["tasks-worker"];
  expect(await deliveryTarget(scope, snapshot.build, progress)).toEqual(target);
  expect(await readDeliveryStage(scope.reader, target, null)).toEqual(stage);
  expect(await liveDeliveryStage(scope.reader, target, null, stage)).toBe(true);
  const result = await applyDeliveryRetirement({
    ...input,
    stepId,
    policyEtag: stage.services.grants[id],
    authorize: async (owned: () => Promise<boolean>) =>
      (await owned()) &&
      (await liveDeliveryStage(scope.reader, target, null, stage)),
  });
  expect(result).toBeDefined();
  if (!result) return;
  const step = previewDeliveryStep(stepId);
  const next = expectedDelivery(stage, result, step);
  expect(next).toBeDefined();
  expect(await readDeliveryStage(scope.reader, target, stepId)).toEqual(next);
  expect(await readDeliveryStage(scope.reader, target, null)).toBeUndefined();
  expect(await liveDeliveryStage(scope.reader, target, null, stage)).toBe(
    false
  );
  expect(await liveDeliveryStage(scope.reader, target, stepId, next)).toBe(
    true
  );
  const api = previewAccountLogicalIds.api;
  const grantParent = previewAccountLogicalIds["tasks-invoker"];
  for (const changed of [
    { policyEtag: stage.services.grants[id] },
    { policyEtag: "fake-etag" },
    { generations: { ...result.generations, [id]: stage.generations[id] } },
    { generations: { ...result.generations, [api]: "17823" } },
    {
      generations: {
        ...result.generations,
        [grantParent]: stage.generations[grantParent],
      },
    },
    { generations: { ...result.generations, [grantParent]: "0" } },
    { extra: true },
  ])
    expect(
      expectedDelivery(stage, { ...result, ...changed }, step)
    ).toBeUndefined();
  expect(stage.services.generations[id]).toBeDefined();
}, 60000);

test("same-head previews retire independently after merge or close with the branch kept", async () => {
  const { queueRemovalFixture } = await import(
    new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
  );
  const { deliveryFixture } = await import(
    new URL("./delivery-progress.test-utils.mjs", import.meta.url).href
  );
  const { retireNextPreviewDelivery: retire } = await import(
    new URL("./retire-preview-delivery.mjs", import.meta.url).href
  );
  const suite = queueRemovalFixture();
  const a = await deliveryFixture(suite, 1, true);
  const b = await deliveryFixture(suite, 2, false);
  const step = "tasks-worker-invoker";
  expect(a.current.desired.version.head_sha).toBe(
    b.current.desired.version.head_sha
  );
  const id = previewServiceInvokerLogicalIds["tasks-worker"];
  const before = structuredClone(b.object(id));
  const claimed = a.current.confirmation.live();
  const bytes = claimed.bytes;
  claimed.bytes = JSON.stringify({
    ...JSON.parse(bytes),
    receipt_generation: b.current.record.live().generation,
    receipt_digest: "b".repeat(64),
  });
  expect((await retire(a.options)).state).toBe("unknown");
  expect(a.writes).toEqual([]);
  claimed.bytes = bytes;
  expect(await retire(a.options)).toEqual({ state: "delivery-retired", step });
  expect(b.object(id)).toEqual(before);
  expect(a.writes).toHaveLength(1);
  expect(b.writes).toEqual([]);
  const intent = a.pair(step, "intent").live;
  a.pair(step, "intent").live = undefined;
  expect((await retire(a.options)).state).toBe("unknown");
  expect(await retire(b.options)).toEqual({ state: "delivery-retired", step });
  a.pair(step, "intent").live = intent;
  const next = { state: "delivery-retired", step: "scheduler-worker-invoker" };
  expect(await Promise.all([retire(a.options), retire(b.options)])).toEqual([
    next,
    next,
  ]);
  for (const preview of [a, b]) {
    expect(preview.writes).toHaveLength(2);
    for (const name of preview.writes)
      expect(name).toContain(preview.current.desired.environment_id);
  }
}, 120000);
