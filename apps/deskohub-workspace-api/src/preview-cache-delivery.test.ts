import { afterEach, expect, test } from "bun:test";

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

const expired = ["tag:workspace-availability-tables", "path:/en-US/faq"];
const workers: { dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.dispose()));
});

async function cacheDeployment(
  mock: unknown,
  options: unknown,
  signer: unknown
) {
  const worker = await taskWorker(mock, options, signer);
  workers.push(worker);
  return worker;
}

test("the API and worker of each PR can expire only their own deployment's cache, even on one commit", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const one = await start(1);
  const two = await start(2);
  const before = mock.writes.length;
  const [a, b] = await Promise.all(
    [one, two].map(({ options }) => cacheDeployment(mock, options, signer))
  );
  const [first, second] = await Promise.all([
    a.publish("api"),
    b.publish("tasks-worker"),
  ]);
  expect(first.queue).not.toBe(second.queue);
  expect(first.target).not.toBe(second.target);
  expect(a.origin).not.toBe(b.origin);
  expect(a.generation).not.toBe(b.generation);

  expect(await a.deliver(second)).toBe(503);
  expect(await b.deliver(first)).toBe(503);
  expect(await b.deliver(first, { rewriteRoute: true })).toBe(401);
  expect(a.sent).toEqual([]);
  expect(b.sent).toEqual([]);
  expect(a.minted).toEqual([]);
  expect(b.minted).toEqual([]);
  expect(await Promise.all([a.deliver(first), b.deliver(second)])).toEqual([
    204, 204,
  ]);
  for (const own of [a, b]) {
    expect(own.expired).toEqual(expired);
    expect(own.minted).toEqual([own.origin]);
    expect(own.sent).toEqual([
      `${own.origin}/api/internal/cache-invalidations`,
    ]);
  }
  expect(await b.receive(a.lastCallback())).toBe(503);
  expect(await b.receive(a.lastCallback(b.origin))).toBe(401);
  expect(b.expired).toEqual(expired);
  expect(mock.writes).toHaveLength(before);
}, 60000);

test("a new approved head rejects the previous task and callback before expiring anything", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const { options } = await start(1);
  const prior = await cacheDeployment(mock, options, signer);
  const pending = await prior.publish("tasks-worker");
  expect(await prior.deliver(pending)).toBe(204);
  const next = (await independentReopenings("publishing"))();
  const current = await cacheDeployment(next.prior.mock, next.options, signer);
  expect(current.generation).not.toBe(prior.generation);
  const latest = await current.publish("api");
  expect(latest.queue).toBe(pending.queue);
  expect(latest.target).not.toBe(pending.target);
  expect(await current.deliver(pending)).toBe(503);
  expect(current.sent).toEqual([]);
  expect(await current.receive(prior.lastCallback(current.origin))).toBe(401);
  expect(current.expired).toEqual([]);
  expect(await current.deliver(latest)).toBe(204);
  expect(current.expired).toEqual(expired);
  expect(prior.expired).toEqual(expired);
  expect(next.writes).toEqual([]);
  expect(next.mutations).toEqual([]);
}, 120000);
