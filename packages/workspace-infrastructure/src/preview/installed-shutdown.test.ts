import { expect, test } from "bun:test";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { inspectQueueRemoval } = await previewAction("queue-removal-controller");
const { closureReaderInput, observeClosureTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { installedShutdown } = await import(
  new URL("./installed-shutdown.test-utils.mjs", import.meta.url).href
);
const { withdrawPreviewFrontend, closePreviewApi } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { verifyClosedPreviewDrain } = await previewAction("drain-controller");
const { queueName } = await previewAction("queue.test-utils");
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);

test("stop new requests with the deployment's own record while callbacks can still drain", async () => {
  const { start, sandbox } = installedShutdown();
  const a = await start();
  const queue = queueName(a.run.desired, "workspace-cache-invalidation");
  const tasks = sandbox.sandbox.queues.tasks;
  tasks.set(queue, { tasks: [{}] });
  const bytes = a.installation.runtime.frontend();
  const policy = structuredClone(a.secret().accessPolicy);
  expect(await withdrawPreviewFrontend(a.options)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(a.installation.runtime.frontend()).toEqual(bytes);
  expect(await closePreviewApi(a.options)).toEqual({ state: "api-closed" });
  const writes = sandbox.writes.length;
  expect(await retirePreviewQueue(a.options)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  expect(sandbox.writes).toHaveLength(writes);
  expect(a.installation.runtime.frontend()).toEqual(bytes);
  expect(a.installation.runtime.api(a.installation.identity.version)).toEqual(
    bytes
  );
  expect(a.secret().accessPolicy).toEqual(policy);
  tasks.delete(queue);
  expect(await retirePreviewQueue(a.options)).toEqual({
    state: "enqueue-revoked",
    topic: previewQueueTopics[0],
  });
  expect(a.installation.rejected).toBeEmpty();
}, 120000);

test("no record reader, changed version or interrupted journal can stop a serving deployment", async () => {
  const { start, sandbox } = installedShutdown();
  const a = await start();
  const { bindingJournalToken, ...ordinary } = a.options;
  const before = sandbox.writes.length;
  for (const options of [
    ordinary,
    { ...ordinary, bindingJournalToken: undefined },
    { ...ordinary, bindingJournalToken: ordinary.sandboxAccessToken },
    { ...ordinary, bindingJournalToken: ordinary.approvalAccessToken },
    { ...ordinary, bindingJournalToken: "foreign-reader" },
  ]) {
    expect((await withdrawPreviewFrontend(options)).state).toBe("unknown");
  }
  const version = a.secret().versions.versions[0];
  const etag = version.etag;
  version.etag = '"replaced"';
  expect((await withdrawPreviewFrontend(a.options)).state).toBe("unknown");
  version.etag = etag;
  const lost = {
    ...a.options,
    request: (target: string, init: RequestInit) => {
      if (
        new Headers(init.headers).get("Authorization") ===
        "Bearer " + bindingJournalToken
      )
        return new Response(null, { status: 503 });
      return a.options.request(target, init);
    },
  };
  expect((await withdrawPreviewFrontend(lost)).state).toBe("unknown");
  expect(sandbox.writes).toHaveLength(before);
  expect(await withdrawPreviewFrontend(a.options)).toEqual({
    state: "frontend-withdrawn",
  });
}, 120000);

test("a stale reader under the environment lease cannot authorize a policy withdrawal", async () => {
  const { start, sandbox } = installedShutdown();
  const a = await start();
  let changed = false;
  const auth = async () => {
    if (sandbox.storage.objects.has(a.run.prefix + "__lease__.json")) {
      changed = true;
      a.secret().accessPolicy.etag = '"changed"';
    }
    return true;
  };
  const before = sandbox.writes.length;
  const result = await withdrawPreviewFrontend({
    ...a.options,
    authorizeShutdown: auth,
  });
  expect(changed).toBe(true);
  expect(result.state).toBe("unknown");
  expect(sandbox.writes).toHaveLength(before);
}, 120000);

test("the confirmed drain pins the record for each queue after the provider integration departs", async () => {
  const { start } = installedShutdown();
  const a = await start();
  await a.drain();
  const retire = await a.remove(true);
  const { options } = retire;
  const audit = observeClosureTransport(options.request);
  const review = closureReaderInput(options, {
    request: audit.request,
    bindingJournalToken: options.bindingJournalToken,
    journalAccessToken: options.journalAccessToken,
    verifyPublishersStopped: options.verifyPublishersStopped,
  });
  const closure = { merged: true, database: "absent" };
  expect(await verifyClosedPreviewDrain(options)).toEqual({
    state: "verified",
    merged: true,
    database: "absent",
  });
  const secret = a.secret();
  const version = secret.versions.versions[0];
  const etag = version.etag;
  version.etag = '"changed"';
  expect((await verifyClosedPreviewDrain(options)).state).toBe("unknown");
  expect((await inspectQueueRemoval(review)).state).toBe("unknown");
  expect((await removeNextPreviewQueue(options)).state).toBe("unknown");
  expect(retire.removed).toBeEmpty();
  version.etag = etag;
  const policy = secret.accessPolicy.etag;
  secret.accessPolicy.etag = '"changed-reader"';
  expect((await verifyClosedPreviewDrain(options)).state).toBe("unknown");
  secret.accessPolicy.etag = policy;
  for (const topic of previewQueueTopics) {
    expect(await inspectQueueRemoval(review)).toEqual({
      state: "remove-next-queue",
      topic,
      ...closure,
    });
    expect(await removeNextPreviewQueue(options)).toEqual({
      state: "queue-removed",
      topic,
    });
  }
  expect(await inspectQueueRemoval(review)).toEqual({
    state: "review-delivery",
    ...closure,
  });
  expect(audit.writes).toBeEmpty();
  expect(retire.removed).toEqual(previewQueueTopics);
  expect(a.secret()).toBe(secret);
}, 240000);

test("reject an invalid or shared record reader before inspecting any provider", async () => {
  const { installedSandbox } = await import(
    new URL("./installed-preview.test-utils.mjs", import.meta.url).href
  );
  const { recordPreviewDrain } = await previewAction("drain-controller");
  const run = installedSandbox().forPr(1);
  const { options, record } = run;
  let reads = 0;
  const attempt = {
    ...options,
    bindingJournalToken: record.viewerToken,
    authorizeShutdown: async () => true,
    verifyPublishersStopped: async () => true,
    authorizeDrain: async () => true,
    authorizeQueueRemoval: async () => true,
    receiptAccessToken: "synthetic-receipt-access",
    journalAccessToken: "synthetic-queue-history",
    request: async () => {
      reads++;
      throw new Error("unexpected provider read");
    },
  };
  for (const value of [
    undefined,
    null,
    12,
    "",
    [],
    options.sandboxAccessToken,
    options.approvalAccessToken,
    options.credentials.GH_TOKEN,
    options.credentials.NEON_API_KEY,
  ]) {
    const result = await withdrawPreviewFrontend({
      ...attempt,
      bindingJournalToken: value,
    });
    expect(result.state).toBe("unknown");
  }
  for (const field of [
    "changeAccessToken",
    "progressAccessToken",
    "receiptAccessToken",
    "journalAccessToken",
  ]) {
    const result = await removeNextPreviewQueue({
      ...attempt,
      [field]: record.viewerToken,
    });
    expect(result.state).toBe("unknown");
  }
  const getter = { ...attempt };
  let accessed = false;
  Object.defineProperty(getter, "bindingJournalToken", {
    get() {
      accessed = true;
      return record.viewerToken;
    },
  });
  expect((await recordPreviewDrain(getter)).state).toBe("unknown");
  expect(accessed).toBe(false);
  expect(reads).toBe(0);
});
