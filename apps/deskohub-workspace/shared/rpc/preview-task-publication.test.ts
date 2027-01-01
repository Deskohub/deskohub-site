import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  type PreviewFrontendStartup,
  previewFrontendStartup,
} from "./preview-frontend-startup";

const { migrationFixture } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);
const { taskWorker, signTasks } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
    import.meta.url
  ).href
);

const paid = "workspace-paid-fulfillment";
const cache = "workspace-cache-invalidation";

test("the verified API and its worker publish only into their PR, through to frontend expiry", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const one = await start(1);
  const two = await start(2);
  const before = mock.writes.length;
  const first = await taskWorker(
    mock,
    one.options,
    signer,
    previewFrontendStartup
  );
  try {
    const second = await taskWorker(
      mock,
      two.options,
      signer,
      previewFrontendStartup
    );
    try {
      expect(first.generation).not.toBe(second.generation);
      const send = async (own: typeof first, other: typeof second) => {
        const frontend: PreviewFrontendStartup = own.frontend;
        const target = await Effect.runPromise(frontend.rpcTarget);
        const request = () =>
          new Request(target.url + target.path, {
            method: "POST",
            headers: target.requestHeaders,
          });
        expect((await other.api.handler(request())).status).toBe(503);
        expect((await own.api.handler(request())).status).toBe(204);
      };
      await Promise.all([send(first, second), send(second, first)]);
      for (const [own, other] of [
        [first, second],
        [second, first],
      ]) {
        const task = own.take(paid);
        expect(own.tokens).toEqual(["api"]);
        expect(await other.deliver(task)).toBe(503);
        expect(await other.deliver(task, { rewriteRoute: true })).toBe(401);
        expect(await own.deliver(task)).toBe(200);
        expect(own.tokens).toEqual(["api", "tasks-worker"]);
        expect(own.expired).toEqual([]);
        const callback = own.take(cache);
        expect(await other.deliver(callback)).toBe(503);
        expect(await other.deliver(callback, { rewriteRoute: true })).toBe(401);
        expect(await own.deliver(callback)).toBe(204);
        expect(await other.receive(own.lastCallback(other.origin))).toBe(401);
        expect(own.expired).toEqual([
          "tag:workspace-availability-reservations",
        ]);
        expect(own.minted).toEqual([own.origin]);
        expect(own.sent).toEqual([
          `${own.origin}/api/internal/cache-invalidations`,
        ]);
        expect(own.pending).toEqual([]);
        expect(own.application.paidRuns).toEqual([own.orderId]);
        expect(own.application.paidLookups).toEqual([own.orderId]);
        expect(own.deliveries).toEqual([
          { topic: paid, mode: "preview", payload: { orderId: own.orderId } },
        ]);
      }
      expect(first.expired).toEqual(second.expired);
      expect(mock.writes).toHaveLength(before);
    } finally {
      await second.dispose();
    }
  } finally {
    await first.dispose();
  }
});

test("a later delivery repeats the tag expiry and acknowledges the same task only after the path succeeds", async () => {
  const { start, mock } = migrationFixture();
  const signer = await signTasks();
  const { options } = await start(1);
  const before = mock.writes.length;
  let paths = 0;
  const startWithInterruptedExpiry: typeof previewFrontendStartup = (
    input,
    dependencies
  ) =>
    previewFrontendStartup(input, {
      ...dependencies,
      expirePath: (path) => {
        if (++paths === 1) throw new Error("synthetic expiry interruption");
        return dependencies.expirePath(path);
      },
    });
  const worker = await taskWorker(
    mock,
    options,
    signer,
    startWithInterruptedExpiry
  );
  try {
    const task = await worker.publish("api");
    const tag = "tag:workspace-availability-tables";
    expect(await worker.deliver(task)).toBe(500);
    expect(worker.expired).toEqual([tag]);
    expect(paths).toBe(1);
    expect(worker.sent).toHaveLength(1);
    expect(worker.minted).toEqual([worker.origin]);
    expect(worker.pending).toEqual([]);
    expect(await worker.deliver(task)).toBe(204);
    expect(worker.expired).toEqual([tag, tag, "path:/en-US/faq"]);
    expect(paths).toBe(2);
    expect(worker.sent).toEqual(
      Array(2).fill(`${worker.origin}/api/internal/cache-invalidations`)
    );
    expect(worker.minted).toEqual([worker.origin, worker.origin]);
    expect(worker.pending).toEqual([]);
    expect(mock.writes).toHaveLength(before);
  } finally {
    await worker.dispose();
  }
}, 60000);
