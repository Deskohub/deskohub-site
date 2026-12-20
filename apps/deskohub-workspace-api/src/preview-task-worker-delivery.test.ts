import { expect, test } from "bun:test";
import {
  previewQueueEnqueuers,
  previewRolloutOrder,
  previewServiceAccounts,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { migrationFixture } = await import(
  new URL(
    "../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);
const { independentReopenings } = await import(
  new URL(
    "../../../packages/workspace-infrastructure/src/preview/reopen-updated-preview.test-utils.mjs",
    import.meta.url
  ).href
);
const { taskWorker, signTasks } = await import(
  new URL("./preview-task-worker.test-utils.mjs", import.meta.url).href
);

const paid = "workspace-paid-fulfillment";
const cache = "workspace-cache-invalidation";
const ordinary = Object.entries(previewQueueEnqueuers).filter(
  ([topic]) => topic !== cache
);

test("two verified workers accept only their own signed tasks from the API and worker publishers", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const one = await start(1);
  const two = await start(2);
  const before = mock.writes.length;
  const [a, b] = await Promise.all(
    [one, two].map(({ options }) => taskWorker(mock, options, signer))
  );
  try {
    expect(a.generation).not.toBe(b.generation);
    for (const [own, other] of [
      [a, b],
      [b, a],
    ]) {
      expect(await own.health()).toBe(200);
      for (const [topic, senders] of ordinary) {
        for (const role of previewRolloutOrder) {
          const message = { role, topic, marker: "synthetic" };
          if (!senders.includes(previewServiceAccounts[role].runtime)) {
            expect(await own.refused(role, topic, message)).toBe(true);
            continue;
          }
          const sent = await own.publish(role, topic, message);
          expect(await other.deliver(sent)).toBe(503);
          expect(await other.deliver(sent, { rewriteRoute: true })).toBe(401);
          expect(other.deliveries).toEqual([]);
          expect(await own.deliver(sent)).toBe(200);
          expect(own.deliveries.splice(0)).toEqual([
            { topic, mode: "preview", payload: message },
          ]);
        }
      }
      const invalidation = await own.publish("api", cache, {
        tags: ["workspace-availability-tables"],
      });
      expect(await own.deliver(invalidation)).toBe(204);
      expect(own.expired).toEqual(["tag:workspace-availability-tables"]);
      expect(own.deliveries).toEqual([]);
      expect(await own.unserved()).toEqual([404, 404, 404]);
    }
    expect(mock.writes).toHaveLength(before);
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
}, 60000);

test("an update keeps the same queue but stops the previous revision's signed task before consumption", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const { options } = await start(1);
  const stage = (await independentReopenings("publishing"))();
  const prior = await taskWorker(mock, options, signer);
  const current = await taskWorker(stage.prior.mock, stage.options, signer);
  try {
    const pending = await prior.publish("api", paid, { marker: "previous" });
    const replacement = await current.publish("api", paid, { marker: "new" });
    expect(prior.fingerprint).not.toBe(current.fingerprint);
    expect(replacement.queue).toBe(pending.queue);
    expect(replacement.target).not.toBe(pending.target);
    expect(await current.deliver(pending)).toBe(503);
    expect(await prior.deliver(replacement)).toBe(503);
    expect(prior.deliveries).toEqual([]);
    expect(current.deliveries).toEqual([]);
    expect(await current.deliver(replacement)).toBe(200);
    expect(current.deliveries).toEqual([
      { topic: paid, mode: "preview", payload: { marker: "new" } },
    ]);
    expect(stage.writes).toEqual([]);
    expect(stage.mutations).toEqual([]);
  } finally {
    await Promise.all([prior.dispose(), current.dispose()]);
  }
}, 120000);
