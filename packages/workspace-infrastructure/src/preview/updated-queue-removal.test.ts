import { expect, test } from "bun:test";
import {
  previewQueueTopics,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { inspectQueueRemoval } = await previewAction("queue-removal-controller");
const { closureReaderInput, observeClosureTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);

const { afterUpdatedDrain } = await import(
  new URL("./updated-queue-removal.test-utils.mjs", import.meta.url).href
);
const { interruptQueue } = await import(
  new URL("./finish-queue-removal.test-utils.mjs", import.meta.url).href
);
const { removeNextPreviewQueue, finishInterruptedPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);

type UpdatedReview = {
  request: typeof fetch;
  journalAccessToken: string;
  changeAccessToken: string;
  progressAccessToken: string;
  verifyPublishersStopped: () => Promise<boolean>;
};

const reviewQueues = async (options: UpdatedReview) => {
  const audit = observeClosureTransport(options.request);
  const review = closureReaderInput(options, {
    request: audit.request,
    journalAccessToken: options.journalAccessToken,
    changeAccessToken: options.changeAccessToken,
    progressAccessToken: options.progressAccessToken,
    verifyPublishersStopped: options.verifyPublishersStopped,
  });
  const result = await inspectQueueRemoval(review);
  expect(audit.writes).toBeEmpty();
  return result;
};

test("only the approved updated deployment can retire its queues and the last surviving worker keeps its pin", async () => {
  const current = await afterUpdatedDrain();
  const { options, entry, removed, progress, live, old, run, mock } = current;
  const other = () =>
    [...mock.storage.objects].filter(([key]) => !key.startsWith(run.prefix));
  const sibling = structuredClone(other());
  const services = () =>
    Object.values(previewServiceLogicalIds).map((id) => entry(id));
  const original = structuredClone(services());
  const refused = async (overrides = {}, count = 0) => {
    expect(
      (await removeNextPreviewQueue({ ...options, ...overrides })).state
    ).toBe("unknown");
    expect(removed).toHaveLength(count);
    expect(entry("__lease__")).toBeUndefined();
  };
  await refused({
    changeAccessToken: undefined,
    progressAccessToken: undefined,
    history: [],
  });
  await refused({ changeAccessToken: options.journalAccessToken });
  const publication = progress("publishing");
  publication.softDeleted.push("93241");
  await refused();
  publication.softDeleted.length = 0;
  const [name, revision] = old.entries().next().value;
  old.delete(name);
  await refused();
  old.set(name, revision);
  const service = live("tasks-worker").service;
  const etag = service.etag;
  service.etag = '"replacement"';
  await refused();
  service.etag = etag;
  for (const [index, topic] of previewQueueTopics.entries()) {
    if (index === 1) {
      const first = progress("api");
      first.noncurrent.push("78219");
      await refused({}, 1);
      first.noncurrent.length = 0;
    }
    expect(await reviewQueues(options)).toEqual({
      state: "remove-next-queue",
      topic,
      merged: true,
      database: "absent",
    });
    expect(await removeNextPreviewQueue(options)).toEqual({
      state: "queue-removed",
      topic,
    });
    expect(services()).toEqual(original);
    expect(other()).toEqual(sibling);
    expect(removed).toEqual(previewQueueTopics.slice(0, index + 1));
  }
  expect(await reviewQueues(options)).toEqual({
    state: "review-delivery",
    merged: true,
    database: "absent",
  });
  expect(await removeNextPreviewQueue(options)).toEqual({
    state: "queues-removed",
  });
  expect(removed).toEqual(previewQueueTopics);
}, 150000);

test("after a lost deletion response an updated preview may release the exact state marker without a provider replay", async () => {
  const current = await afterUpdatedDrain(false);
  const { again, topic, calls } = await interruptQueue(current, current, 1);
  const { removed, progress, entry } = current;
  const sent = removed.slice();
  const published = progress("publishing");
  published.noncurrent.push("81211");
  expect(await reviewQueues(again)).toEqual({
    state: "unknown",
    reason: "queue-removal-unverified",
  });
  expect((await finishInterruptedPreviewQueue(again)).state).toBe("unknown");
  expect(removed).toEqual(sent);
  published.noncurrent.length = 0;
  expect(await reviewQueues(again)).toEqual({
    state: "finish-queue-marker",
    topic,
    merged: false,
    database: "present",
  });
  expect(await finishInterruptedPreviewQueue(again)).toEqual({
    state: "queue-marker-removed",
    topic,
  });
  expect(removed).toEqual(sent);
  expect(entry("__lease__")).toBeUndefined();
  expect(
    calls.filter(
      ({ url, method }: { url: URL; method: string }) =>
        method === "DELETE" && url.hostname === "cloudtasks.googleapis.com"
    )
  ).toEqual([]);
  expect((await finishInterruptedPreviewQueue(again)).state).toBe("unknown");
  expect(removed).toEqual(sent);
}, 150000);
