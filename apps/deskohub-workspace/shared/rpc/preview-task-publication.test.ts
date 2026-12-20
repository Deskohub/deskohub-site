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
        expect(own.expired).toEqual(["tag:workspace-availability-tables"]);
        expect(own.minted).toEqual([own.origin]);
        expect(own.sent).toEqual([
          own.origin + "/api/internal/cache-invalidations",
        ]);
        expect(own.pending).toEqual([]);
        expect(own.deliveries).toEqual([
          { topic: paid, mode: "preview", payload: { marker: own.generation } },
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
