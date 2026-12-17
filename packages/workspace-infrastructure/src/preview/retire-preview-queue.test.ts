import { expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewPublishingGrants,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { publishForDrain, stopForDrain } = await import(
  new URL("./preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { inspectPreviewDrain, planQueueGrantRemoval } =
  await previewAction("closure-controller");
const { queueName } = await previewAction("queue.test-utils");
const first = previewQueueTopics[0];
interface Call {
  url: URL;
  method: string;
  body?: string;
}
const isPolicy = (call: Call) =>
  call.url.hostname === "cloudtasks.googleapis.com" &&
  call.url.pathname.endsWith(":setIamPolicy");
const isStorage = (call: Call) =>
  call.url.hostname === "storage.googleapis.com";
const rowOf = (call: Call) =>
  call.url.searchParams.get("name") ??
  decodeURIComponent(call.url.pathname.split("/o/")[1] ?? "");
const isLease = (call: Call) => rowOf(call).endsWith("/__lease__.json");
const isLeaseRelease = (call: Call) =>
  isStorage(call) && isLease(call) && call.method === "DELETE";
const isRowDelete = (call: Call) =>
  isStorage(call) && !isLease(call) && call.method === "DELETE";
const optionsFor = (run: { options: object }) => ({
  ...run.options,
  verifyPublishersStopped: async () => true,
});
const stopped = {
  state: "observed",
  database: "present",
  queues: "no-pending-tasks",
  queueGrants: "absent",
};
const waiting = {
  state: "wait",
  reason: "enqueue-grants-remain",
  database: "present",
};
const revoked = (topic: string) => ({ state: "enqueue-revoked", topic });
const unknown = { state: "unknown", reason: "retirement-unconfirmed" };
const published = async (run: { options: object }) => {
  await publishForDrain(run);
  await stopForDrain(run);
};

test("a fresh drain retires exactly one queue per apply and leaves workers, secrets, other grants and the sibling alone", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const sibling = mock.forPr(suite, 2);
  await Promise.all([published(run), publishForDrain(sibling)]);
  const options = optionsFor(run);
  const holder = mock.storage.objects;
  const calls = mock.calls;
  const count = mock.writes.length;
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [];
  const from = calls.length;
  for (const [index, topic] of previewQueueTopics.entries()) {
    expect(await inspectPreviewDrain(run.options)).toEqual(waiting);
    const plan = await planQueueGrantRemoval(run.options);
    expect(plan.remove.map((item: { topic: string }) => item.topic)).toEqual(
      previewQueueTopics.slice(index)
    );
    const name = queueName(run.desired, topic);
    const policy = mock.sandbox.queues.queuePolicies.get(name);
    const etag = policy.etag;
    const before = new Map<string, { generation: string; text: string }>(
      holder
    );
    const start = calls.length;
    expect(await retirePreviewQueue(options)).toEqual(revoked(topic));
    const step: Call[] = calls.slice(start);
    expect(mock.writes).toHaveLength(count + index + 1);
    expect(step.filter(isPolicy)).toHaveLength(1);
    const write = step.find(isPolicy);
    if (!write) throw new Error("Missing policy write");
    expect(write.url.pathname).toBe(`/v2/${name}:setIamPolicy`);
    expect(JSON.parse(write.body ?? "")).toEqual({
      policy: { version: 1, etag, bindings: [] },
    });
    expect(policy.etag).not.toBe(etag);
    expect(policy.bindings).toEqual([]);
    const grants = previewPublishingGrants.filter(
      (grant) => grant.topic === topic
    );
    const key = (logicalId: string) => `${run.prefix}${logicalId}.json`;
    const removed = grants.map((grant) => key(grant.logicalId));
    const changed = new Set([
      key(previewQueueLogicalIds[topic]),
      ...grants.map((grant) => key(previewAccountLogicalIds[grant.account])),
    ]);
    expect(step.filter(isRowDelete).map(rowOf).sort()).toEqual(
      [...removed].sort()
    );
    expect(step.slice(0, step.indexOf(write)).some(isRowDelete)).toBe(false);
    expect(holder.size).toBe(before.size - removed.length);
    for (const [path, row] of before) {
      const now = holder.get(path);
      if (removed.includes(path)) expect(now).toBeUndefined();
      else if (changed.has(path)) {
        const original = JSON.parse(row.text);
        original.downstream = original.downstream.filter(
          (id: string) => !removed.includes(key(id))
        );
        const after = JSON.parse(now.text);
        original.downstream.sort();
        after.downstream.sort();
        expect(after).toEqual(original);
        expect(now.generation).not.toBe(row.generation);
      } else expect(now).toEqual(row);
    }
    const release = step.findIndex(isLeaseRelease);
    expect(release).toBeGreaterThan(step.indexOf(write));
    expect(
      step
        .slice(release + 1)
        .some((call) => call.url.pathname.endsWith(":getIamPolicy"))
    ).toBe(true);
    for (const grant of grants) {
      const id = key(grant.logicalId);
      const updates = step.filter(
        (call) =>
          isStorage(call) && call.method === "POST" && rowOf(call) === id
      );
      expect(updates).toHaveLength(1);
      const [mark] = updates;
      const original = before.get(id);
      if (!mark || !original)
        throw new Error("Missing grant or deletion marker");
      expect(mark.url.searchParams.get("ifGenerationMatch")).toBe(
        original.generation
      );
      expect(step.indexOf(mark)).toBeLessThan(step.indexOf(write));
      const removal = step.find(
        (call) => isRowDelete(call) && rowOf(call) === id
      );
      expect(removal?.url.searchParams.get("ifGenerationMatch")).toMatch(
        /^[1-9]\d*$/
      );
      expect(removal?.url.searchParams.get("ifGenerationMatch")).not.toBe(
        before.get(id)?.generation
      );
    }
  }
  expect(await inspectPreviewDrain(run.options)).toEqual(stopped);
  expect(await inspectPreviewDrain(sibling.options)).toEqual(waiting);
  const final = calls.length;
  expect(await retirePreviewQueue(options)).toEqual(stopped);
  expect(
    calls
      .slice(final)
      .some((call: Call) => isStorage(call) && call.method !== "GET")
  ).toBe(false);
  expect(mock.writes.slice(count).every(isPolicy)).toBe(true);
  expect(
    calls
      .slice(from)
      .every(
        (call: Call) =>
          !call.url.pathname.includes("connection_uri") &&
          !call.url.pathname.endsWith(":access")
      )
  ).toBe(true);
}, 30000);

test("a busy queue, a missing gate or an unapproved run leaves even the stage lease untouched", async () => {
  const mock = initialServiceSandbox();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  await published(run);
  const from = mock.calls.length;
  const start = mock.writes.length;
  const name = queueName(run.desired, first);
  const options = optionsFor(run);
  mock.sandbox.queues.tasks.set(name, { tasks: [{}] });
  expect(await retirePreviewQueue(options)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  mock.sandbox.queues.tasks.delete(name);
  expect((await retirePreviewQueue(run.options)).state).toBe("unknown");
  const source = run.options.request;
  expect(
    (
      await retirePreviewQueue({
        ...options,
        request: (url: string, init: RequestInit) =>
          url.endsWith("/approvals") ? Response.json([]) : source(url, init),
      })
    ).state
  ).toBe("unknown");
  expect(
    mock.calls
      .slice(from)
      .some((call: Call) => isStorage(call) && call.method !== "GET")
  ).toBe(false);
  expect(mock.writes).toHaveLength(start);
}, 15000);

for (const fault of [
  "conflict",
  "lost mutation",
  "lost readback",
  "lost state",
  "work after release",
  "changed head",
  "new stop failure",
]) {
  test("an uncertain retirement never replays or drops unrelated grants on " +
    fault, async () => {
    const mock = initialServiceSandbox();
    const suite = setup();
    let draining = false;
    let sent = false;
    let stoppedPublishers = true;
    const run = mock.forPr(
      suite,
      1,
      (call: Call) => {
        if (!draining) return;
        if (isPolicy(call)) {
          sent = true;
          if (fault === "conflict") return new Response(null, { status: 409 });
        }
        if (
          sent &&
          fault === "lost readback" &&
          call.url.pathname.endsWith(":getIamPolicy")
        )
          return new Response(null, { status: 503 });
        if (fault === "lost state" && isRowDelete(call))
          return new Response(null, { status: 412 });
      },
      (call: Call) => {
        if (!draining) return;
        if (isPolicy(call) && fault === "lost mutation")
          throw new Error("private provider reply");
        if (isLeaseRelease(call)) {
          if (fault === "work after release")
            mock.sandbox.queues.tasks.set(queueName(run.desired, first), {
              tasks: [{}],
            });
          if (fault === "changed head")
            suite.world.prs.get(1).head.sha = "f".repeat(40);
          if (fault === "new stop failure") stoppedPublishers = false;
        }
      }
    );
    await published(run);
    const options = {
      ...run.options,
      verifyPublishersStopped: async () => stoppedPublishers,
    };
    const from = mock.calls.length;
    const start = mock.writes.length;
    draining = true;
    const outcome = await retirePreviewQueue(options);
    if (fault === "work after release")
      expect(outcome).toMatchObject({
        state: "wait",
        reason: "queue-draining",
      });
    else expect(outcome).toEqual(unknown);
    expect(sent).toBe(true);
    expect(mock.writes).toHaveLength(start + 1);
    if (["conflict", "lost mutation", "lost readback"].includes(fault))
      expect(mock.calls.slice(from).some(isRowDelete)).toBe(false);
    expect((await retirePreviewQueue(options)).state).not.toBe(
      "enqueue-revoked"
    );
    expect(mock.writes).toHaveLength(start + 1);
  }, 12000);
}

for (const fault of [
  "retain",
  "first marker",
  "second marker",
  "publisher resumed",
  "work arrived",
  "lost lease",
]) {
  test(`no queue policy change or grant deletion after ${fault}`, async () => {
    const mock = initialServiceSandbox();
    const suite = setup();
    let draining = false;
    let stoppedPublishers = true;
    let markers = 0;
    let witnessed = false;
    const run = mock.forPr(
      suite,
      1,
      (call: Call) => {
        if (
          !draining ||
          !isStorage(call) ||
          call.method !== "POST" ||
          isLease(call)
        )
          return;
        if (!rowOf(call).includes("Enqueuer")) {
          if (fault === "retain") {
            witnessed = true;
            return new Response(null, { status: 412 });
          }
          return;
        }
        markers++;
        if (
          (markers === 1 && fault === "first marker") ||
          (markers === 2 && fault === "second marker")
        ) {
          witnessed = true;
          return new Response(null, { status: 412 });
        }
      },
      (call: Call) => {
        if (
          !draining ||
          markers !== 2 ||
          !isStorage(call) ||
          call.method !== "POST" ||
          !rowOf(call).includes("Enqueuer")
        )
          return;
        if (fault === "publisher resumed") {
          witnessed = true;
          stoppedPublishers = false;
        }
        if (fault === "work arrived") {
          witnessed = true;
          mock.sandbox.queues.tasks.set(queueName(run.desired, first), {
            tasks: [{}],
          });
        }
        if (fault === "lost lease") {
          witnessed = true;
          const key = `${run.prefix}__lease__.json`;
          const lease = mock.storage.objects.get(key);
          mock.storage.objects.set(key, { ...lease, generation: "843211" });
        }
      }
    );
    await published(run);
    const start = mock.writes.length;
    const from = mock.calls.length;
    draining = true;
    const result = await retirePreviewQueue({
      ...run.options,
      verifyPublishersStopped: async () => stoppedPublishers,
    });
    expect(witnessed).toBe(true);
    if (fault === "work arrived")
      expect(result).toMatchObject({ state: "wait", reason: "queue-draining" });
    else expect(result).toEqual(unknown);
    expect(mock.writes).toHaveLength(start);
    expect(mock.calls.slice(from).some(isRowDelete)).toBe(false);
  }, 10000);
}
