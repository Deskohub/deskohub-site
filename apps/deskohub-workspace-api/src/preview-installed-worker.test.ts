import { afterEach, expect, test } from "bun:test";

const { firstPreviewPair, publishPreviewPair } = await import(
  new URL(
    "../../../packages/workspace-infrastructure/src/preview/first-preview-publication.test-utils.mjs",
    import.meta.url
  ).href
);
const { publishedRuntime, signTasks, taskWorker } = await import(
  new URL("./preview-task-worker.test-utils.mjs", import.meta.url).href
);
const { invokeApi, publishedTarget, syntheticFrontend } = await import(
  new URL("./preview-installed-worker.test-utils.mjs", import.meta.url).href
);

const paid = "workspace-paid-fulfillment";
const cache = "workspace-cache-invalidation";
const timeout = 120000;

const workers: { dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.dispose()));
});

test(
  "an installed pair delivers API tasks and cache callbacks only to the matching worker and frontend",
  async () => {
    const pair = await publishPreviewPair(
      firstPreviewPair({ installed: true })
    );
    const { original, sibling } = pair;
    const signer = await signTasks();

    expect(original.sandbox).toBe(sibling.sandbox);
    expect(original.sandbox.recordVersions.size).toBe(0);

    const target = publishedTarget(original);
    const targetSibling = publishedTarget(sibling);
    const writesBeforeInitial = original.sandbox.writes.length;

    const live = await publishedRuntime(
      target.sandbox,
      target.options,
      target.record
    );
    const liveSibling = await publishedRuntime(
      targetSibling.sandbox,
      targetSibling.options,
      targetSibling.record
    );
    const settings = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";
    const originalSettings = live.runtime("api")[settings];
    expect(
      typeof originalSettings === "string" && originalSettings.length > 0
    ).toBe(true);
    expect(live.runtime("tasks-worker")[settings] === originalSettings).toBe(
      true
    );
    expect(liveSibling.runtime("api")[settings] === originalSettings).toBe(
      false
    );
    for (const host of [live, liveSibling]) {
      const scheduler = host.runtime("scheduler-worker");
      expect(Object.hasOwn(scheduler, settings)).toBe(false);
      for (const role of ["api", "tasks-worker", "scheduler-worker"]) {
        expect(Object.hasOwn(host.runtime(role), "DATABASE_URL")).toBe(true);
      }
      expect(Object.hasOwn(host.env, settings)).toBe(false);
      for (const env of [
        host.runtime("api"),
        host.runtime("tasks-worker"),
        scheduler,
        host.env,
      ]) {
        for (const name of [
          "BETTER_AUTH_SECRETS",
          "CHECKOUT_PAY_STATE_KEYS",
          "RESERVATION_ACCESS_TOKEN_SECRET",
          "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_V1",
          "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
        ])
          expect(Object.hasOwn(env, name)).toBe(false);
      }
    }

    const worker = await taskWorker(
      target.sandbox,
      target.options,
      signer,
      syntheticFrontend,
      target.record
    );
    workers.push(worker);
    const otherWorker = await taskWorker(
      targetSibling.sandbox,
      targetSibling.options,
      signer,
      syntheticFrontend,
      targetSibling.record
    );
    workers.push(otherWorker);

    expect(original.sandbox.writes).toHaveLength(writesBeforeInitial);
    expect(original.sandbox.recordVersions.size).toBe(0);
    expect(worker.generation).not.toBe(otherWorker.generation);
    expect(worker.origin).not.toBe(otherWorker.origin);
    expect(worker.fingerprint).not.toBe(otherWorker.fingerprint);
    expect(worker.frontend.binding).toEqual(target.record.runtime.frontend());
    expect(otherWorker.frontend.binding).toEqual(
      targetSibling.record.runtime.frontend()
    );
    expect(worker.frontend.binding).not.toEqual(otherWorker.frontend.binding);
    expect(await worker.health()).toBe(200);
    expect(await otherWorker.health()).toBe(200);
    expect(await worker.unserved()).toEqual([404, 404, 404]);

    // Each PR's simulated API publishes a task into its own queue, which its
    // tasks worker consumes and converts into its own cache callback.
    for (const [own, other] of [
      [worker, otherWorker],
      [otherWorker, worker],
    ]) {
      expect(await invokeApi(other, own.generation)).toBe(503);
      expect(await invokeApi(own)).toBe(204);
      const paidTask = own.take(paid);
      expect(own.tokens).toEqual(["api"]);
      const otherDeliveries = other.deliveries.length;
      expect(await other.deliver(paidTask)).toBe(503);
      expect(await other.deliver(paidTask, { rewriteRoute: true })).toBe(401);
      expect(other.deliveries).toHaveLength(otherDeliveries);
      expect(await own.deliver(paidTask)).toBe(200);
      expect(own.tokens).toEqual(["api", "tasks-worker"]);
      expect(own.application.paidRuns).toEqual([own.orderId]);
      expect(own.application.paidLookups).toEqual([own.orderId]);
      expect(own.deliveries).toEqual([
        { topic: paid, mode: "preview", payload: { orderId: own.orderId } },
      ]);
      expect(own.expired).toEqual([]);

      const cacheTask = own.take(cache);
      expect(await other.deliver(cacheTask)).toBe(503);
      expect(await other.deliver(cacheTask, { rewriteRoute: true })).toBe(401);
      expect(await own.deliver(cacheTask)).toBe(204);
      expect(await other.receive(own.lastCallback(other.origin))).toBe(401);
      expect(own.expired).toEqual(["tag:workspace-availability-reservations"]);
      expect(own.minted).toEqual([own.origin]);
      expect(own.sent).toEqual([
        `${own.origin}/api/internal/cache-invalidations`,
      ]);
      expect(own.pending).toEqual([]);
    }

    expect(original.sandbox.writes).toHaveLength(writesBeforeInitial);
  },
  timeout
);

test(
  "a queued cache callback can retry on its original installation after admission closes",
  async () => {
    const preview = new URL(
      "../../../packages/workspace-infrastructure/src/preview/",
      import.meta.url
    );
    const { installedShutdown } = await import(
      new URL("installed-shutdown.test-utils.mjs", preview).href
    );
    const { retirePreviewQueue } = await import(
      new URL("retire-preview-queue.mjs", preview).href
    );
    const { migrationSample } = await import(
      new URL("verify-preview-migration.test-utils.mjs", preview).href
    );
    const { shutdownReviewHost } = await import(
      new URL("review-preview-shutdown-job.test-utils.mjs", preview).href
    );
    const { start, sandbox } = installedShutdown();
    const owner = await start();
    const other = await start(2);
    const signer = await signTasks();
    const expiryFailure: { path?: string } = { path: "/en-US/faq" };
    const boot = async (
      target: typeof owner,
      failure?: typeof expiryFailure
    ) => {
      const sample = migrationSample(target.run, target.pr);
      const worker = await taskWorker(
        sandbox,
        sample.options,
        signer,
        syntheticFrontend,
        target.installation,
        { expiryFailure: failure }
      );
      workers.push(worker);
      return worker;
    };
    const worker = await boot(owner, expiryFailure);
    const sibling = await boot(other);
    const pending = await worker.publish("api");
    const resources = owner.run.desired.resources;
    expect(pending.queue).toBe(resources.queues[cache]);
    const queue = `projects/${resources.project}/locations/${resources.region}/queues/${pending.queue}`;
    const { tasks } = sandbox.sandbox.queues;
    tasks.set(queue, { tasks: [pending] });
    const admission = shutdownReviewHost("admission", owner.options);
    const drain = shutdownReviewHost("drain", owner.options);
    const otherAdmission = shutdownReviewHost("admission", other.options);
    expect(await admission.run()).toEqual({ state: "withdraw-frontend" });
    await owner.stop();
    const writes = sandbox.writes.length;
    expect(await admission.run()).toEqual({ state: "review-drain" });
    const waiting = { state: "wait", reason: "queue-draining" };
    expect(await drain.run()).toEqual(waiting);
    expect(await retirePreviewQueue(owner.options)).toMatchObject({
      state: "wait",
      reason: "queue-draining",
    });
    const { identity, runtime } = owner.installation;
    expect(runtime.worker(identity.version)).toEqual(worker.frontend.binding);
    expect(runtime.frontend()).toEqual(worker.frontend.binding);
    expect(await sibling.deliver(pending)).toBe(503);
    expect(sibling.sent).toBeEmpty();
    expect(worker.expired).toBeEmpty();

    // A partial expiry leaves the task outstanding. The same worker
    // must be able to retry it even with admission closed.
    expect(await worker.deliver(pending)).toBe(500);
    const tag = "tag:workspace-availability-tables";
    expect(worker.expired).toEqual([tag]);
    expect(await drain.run()).toEqual(waiting);
    expect(await otherAdmission.run()).toEqual({ state: "withdraw-frontend" });
    expect(runtime.worker(identity.version)).toEqual(worker.frontend.binding);
    delete expiryFailure.path;
    expect(await worker.deliver(pending)).toBe(204);
    const callbackUrl = `${worker.origin}/api/internal/cache-invalidations`;
    expect(worker.sent).toEqual([callbackUrl, callbackUrl]);
    expect(worker.expired).toEqual([tag, tag, "path:/en-US/faq"]);
    expect(sibling.expired).toBeEmpty();
    expect(sandbox.writes).toHaveLength(writes);
    // The operator also waits until the provider confirms the task is gone.
    expect(await drain.run()).toEqual(waiting);
    tasks.delete(queue);
    const proposed = await drain.run();
    expect(proposed.state).toBe("retire-queue-grant");
    expect(sandbox.writes).toHaveLength(writes);
    expect(await retirePreviewQueue(owner.options)).toEqual({
      state: "enqueue-revoked",
      topic: proposed.topic,
    });
    for (const review of [admission, drain, otherAdmission]) {
      expect(review.transport.writes).toBeEmpty();
    }
  },
  timeout
);
