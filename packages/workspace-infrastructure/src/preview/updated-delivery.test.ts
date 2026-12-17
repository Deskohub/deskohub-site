import { expect, test } from "bun:test";
import {
  previewDeliverySteps,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { updatedDelivery } = await import(
  new URL("./updated-delivery.test-utils.mjs", import.meta.url).href
);
const { retireNextPreviewDelivery } = await import(
  new URL("./retire-preview-delivery.mjs", import.meta.url).href
);

test("retire an updated preview in order with the same published service pins and historical revisions", async () => {
  const { options, owned, writes, current, pair, mock } =
    await updatedDelivery();
  const { run, old, progress } = current;
  const other = () =>
    [...mock.storage.objects].filter(([key]) => !key.startsWith(run.prefix));
  const sibling = structuredClone(other());
  const refused = async (index: number, overrides = {}) => {
    expect(
      (await retireNextPreviewDelivery({ ...options, ...overrides })).state
    ).toBe("unknown");
    expect(writes).toHaveLength(index);
    expect(mock.storage.objects.has(run.prefix + "__lease__.json")).toBe(false);
  };
  await refused(0, {
    changeAccessToken: undefined,
    progressAccessToken: undefined,
    history: [],
  });
  await refused(0, { changeAccessToken: options.retirementAccessToken });
  const pins = Array.from(
    owned.values(),
    ({ service }: { service: { etag: string } }) => service.etag
  );
  const [name, revision] = old.entries().next().value;
  old.delete(name);
  await refused(0);
  old.set(name, revision);
  for (const [index, step] of previewDeliverySteps.entries()) {
    const reference = progress("publishing");
    reference.noncurrent.push("88341");
    await refused(index);
    reference.noncurrent.length = 0;
    if (index === 1 || step.kind === "service") {
      const service =
        index === 1
          ? current.live("tasks-worker").service
          : current.live(step.target).service;
      const original = service.etag;
      service.etag = '"moved-after-publishing"';
      await refused(index);
      service.etag = original;
      expect(pins).toContain(original);
    }
    expect(await retireNextPreviewDelivery(options), step.id).toEqual({
      state: "delivery-retired",
      step: step.id,
    });
    expect(pair(step.id, "intent").live).toBeDefined();
    expect(pair(step.id, "completion").live).toBeDefined();
    expect(writes).toHaveLength(index + 1);
    expect(other()).toEqual(sibling);
    if (step.kind === "service")
      expect(current.live(step.target)).toBeUndefined();
  }
  expect(old.size).toBe(0);
  expect(
    [...mock.storage.objects.keys()].some((key: string) =>
      key.startsWith(run.prefix)
    )
  ).toBe(false);
  expect((await retireNextPreviewDelivery(options)).state).toBe(
    "delivery-removed"
  );
}, 180000);

test("a missing reply after deleting an updated worker never releases its marker or retries the provider", async () => {
  const { options, writes, actions, current, pair, object } =
    await updatedDelivery(false);
  for (const step of previewDeliverySteps.slice(0, 2)) {
    expect(await retireNextPreviewDelivery(options)).toEqual({
      state: "delivery-retired",
      step: step.id,
    });
  }
  const step = "tasks-worker-service";
  const leaf = previewServiceLogicalIds["tasks-worker"];
  const sibling = current.live("scheduler-worker");
  const prior = structuredClone(sibling);
  actions.removed = () => {
    throw new Error("lost operation");
  };
  expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
  expect(current.live("tasks-worker")).toBeUndefined();
  expect(writes).toHaveLength(3);
  expect(pair(step, "intent").live).toBeDefined();
  expect(pair(step, "completion").live).toBeUndefined();
  const marker = structuredClone(object(leaf));
  expect(JSON.parse(marker.text).status).toBe("deleting");
  actions.removed = undefined;
  expect((await retireNextPreviewDelivery(options)).state).toBe("unknown");
  expect(writes).toHaveLength(3);
  expect(object(leaf)).toEqual(marker);
  expect(current.live("scheduler-worker")).toEqual(prior);
}, 150000);
