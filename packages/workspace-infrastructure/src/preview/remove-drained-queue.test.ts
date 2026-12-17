import { expect, test } from "bun:test";
import {
  previewQueueLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";

const { queueRemovalFixture } = await import(
  new URL("./preview-queue-removal.test-utils.mjs", import.meta.url).href
);
const { removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);

test("only a recorded, closed drain may remove its own queues in order, even with a sibling at the same head", async () => {
  const { closed, journals, mock } = queueRemovalFixture();
  const [first, sibling] = await Promise.all([closed(), closed(2, false)]);
  const siblingBefore = await sibling.inspect();
  const approved = (await first.inspect()).target.expected.rollout
    .deployment_id;
  const receipt = JSON.parse(first.record.live().bytes);
  let previous = first.record.live().generation;
  let before = receipt.evidence_digest;
  for (const [index, topic] of previewQueueTopics.entries()) {
    const stage = (await first.inspect(index)).stage;
    const result = await removeNextPreviewQueue({
      ...first.options,
      topic: previewQueueTopics.at(-1),
      generations: {},
      receipt: {},
    });
    expect(result).toEqual({ state: "queue-removed", topic });
    expect(first.removed).toEqual(previewQueueTopics.slice(0, index + 1));
    expect(journals.uploads()).toHaveLength(index + 1);
    expect(mock.storage.objects.has(first.row(topic))).toBe(false);
    const { live } = first.journal(topic);
    const entry = JSON.parse(new TextDecoder().decode(live.bytes));
    expect(entry.previous_generation).toBe(previous);
    expect(entry.before_digest).toBe(before);
    expect(entry.drain_generation).toBe(first.record.live().generation);
    expect(entry.row_generation).toBe(
      stage.generations[previewQueueLogicalIds[topic]]
    );
    expect(entry.marker_generation).not.toBe(entry.row_generation);
    expect(entry.marker_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(entry.after_digest).not.toBe(before);
    expect(entry.topic).toBe(topic);
    expect(entry.closed_at).toBe(first.pr.closed_at);
    expect(entry.head_sha).toBe(first.desired.version.head_sha);
    expect(entry.environment_id).toBe(first.desired.environment_id);
    previous = live.generation;
    before = entry.after_digest;
  }
  expect(await removeNextPreviewQueue(first.options)).toEqual({
    state: "queues-removed",
  });
  expect(journals.uploads()).toHaveLength(previewQueueTopics.length);
  expect((await sibling.inspect()).stage).toEqual(siblingBefore.stage);
  expect(sibling.approvals).toHaveLength(0);
  expect(first.approvals[0]).toEqual({
    environment_id: first.desired.environment_id,
    head_sha: first.desired.version.head_sha,
    deployment_id: approved,
    topic: firstTopic,
    queue: first.desired.resources.queues[firstTopic],
    merged: true,
    closed_at: first.pr.closed_at,
  });
  expect(await removeNextPreviewQueue(sibling.options)).toEqual({
    state: "queue-removed",
    topic: firstTopic,
  });
  expect(sibling.approvals[0].merged).toBe(false);
}, 60000);

const firstTopic = "workspace-cache-invalidation";
const laterTopic = "workspace-email-automation-unit";
const expectedUnknown = {
  state: "unknown",
  reason: "queue-removal-unverified",
};

test("refuse a reopened PR, missing authority, stale proof or any unexplained queue absence before taking a lease", async () => {
  const { closed, mock, journals } = queueRemovalFixture();
  const current = await closed();
  const { options, pr, cloud, hooks, record } = current;
  const prefix = current.run.prefix;
  const rows = () =>
    Array.from(mock.storage.objects.keys()).filter((key) =>
      String(key).startsWith(prefix)
    );
  const original = rows();
  const touched: string[] = [];
  hooks.intercept = (url: URL, init: RequestInit) => {
    if (url.host === "storage.googleapis.com" && init.method !== "GET")
      touched.push(url.host);
  };
  for (const name of [
    "receiptAccessToken",
    "journalAccessToken",
    "authorizeQueueRemoval",
    "verifyPublishersStopped",
    "approvalAccessToken",
  ]) {
    expect(
      (await removeNextPreviewQueue({ ...options, [name]: undefined })).state
    ).toBe("unknown");
  }
  for (const journalAccessToken of [
    options.receiptAccessToken,
    options.approvalAccessToken,
    options.sandboxAccessToken,
  ]) {
    let journalReads = 0;
    const request = async (target: URL, init: RequestInit) => {
      const url = new URL(target);
      if (url.searchParams.get("prefix")?.startsWith("preview-queue-removals/"))
        journalReads++;
      return options.request(target, init);
    };
    expect(
      (
        await removeNextPreviewQueue({
          ...options,
          journalAccessToken,
          request,
        })
      ).state
    ).toBe("unknown");
    expect(journalReads).toBe(0);
  }
  const old = pr.state;
  pr.state = "open";
  expect((await removeNextPreviewQueue(options)).state).toBe("unknown");
  pr.state = old;
  for (const answer of [false, 1, "true", {}, null, undefined]) {
    expect(
      await removeNextPreviewQueue({
        ...options,
        authorizeQueueRemoval: () => answer,
      })
    ).toEqual(expectedUnknown);
  }
  const receipt = record.live();
  const bytes = receipt.bytes;
  for (const field of [
    "approval_digest",
    "evidence_digest",
    "build_generation",
  ]) {
    receipt.bytes = JSON.stringify({
      ...JSON.parse(bytes),
      [field]: field === "build_generation" ? "420" : "c".repeat(64),
    });
    expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  }
  receipt.bytes = bytes;
  const confirmation = current.confirmation.live();
  const saved = confirmation.bytes;
  confirmation.bytes = JSON.stringify({
    ...JSON.parse(saved),
    receipt_generation: "4321",
  });
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  confirmation.bytes = saved;
  const tasks = cloud.tasks;
  const name = current.name(laterTopic);
  tasks.set(name, { tasks: [{}] });
  expect(await removeNextPreviewQueue(options)).toMatchObject({
    state: "alert",
    reason: "database-retired-with-work",
  });
  tasks.delete(name);
  const later = current.journal(laterTopic);
  later.softDeleted.push("42");
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  later.softDeleted.pop();
  expect(rows()).toEqual(original);
  const removed = current.name(firstTopic);
  mock.resources.delete(removed);
  cloud.queues.delete(removed);
  cloud.queuePolicies.delete(removed);
  mock.storage.objects.delete(current.row(firstTopic));
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  expect(touched).toEqual([]);
  expect(current.removed).toEqual([]);
  expect(journals.uploads()).toHaveLength(0);
}, 45000);

for (const fault of [
  "authorization withdrawn",
  "intent answer lost",
  "grant returned",
  "database retired with work",
  "marker changed",
  "PR reopened",
  "lease lost",
  "provider conflict",
  "delete answer lost",
  "row conflict",
  "late task",
]) {
  test(`no replay or advance to a second queue after ${fault}`, async () => {
    const { closed, mock, journals } = queueRemovalFixture();
    const current = await closed();
    const { options, pr, hooks, cloud, removed } = current;
    const key = current.row(firstTopic);
    const next = current.row(laterTopic);
    const other = structuredClone(mock.storage.objects.get(next));
    const lease = `${current.run.prefix}__lease__.json`;
    const name = current.name(firstTopic);
    const tasks = () =>
      cloud.tasks.set(current.name(laterTopic), { tasks: [{}] });
    let deleting = false;
    let postIntent = false;
    hooks.approve = () => {
      deleting =
        JSON.parse(mock.storage.objects.get(key).text).status === "deleting";
      if (fault === "authorization withdrawn" && deleting) return false;
      return true;
    };
    hooks.journal = (_url: URL, init: RequestInit) => {
      if (init.method !== "POST") return;
      expect(deleting).toBe(true);
      postIntent = true;
      if (fault === "intent answer lost")
        throw new Error("private journal reply");
      if (fault === "grant returned")
        cloud.queuePolicies.set(name, {
          bindings: [
            { role: "roles/cloudtasks.enqueuer", members: ["allUsers"] },
          ],
          etag: "AQID",
        });
      if (fault === "database retired with work") tasks();
      if (fault === "marker changed")
        mock.storage.objects.get(key).generation = "9800";
      if (fault === "PR reopened") pr.state = "open";
      if (fault === "lease lost") mock.storage.objects.delete(lease);
    };
    hooks.beforeDelete = () => {
      expect(postIntent).toBe(true);
      if (fault === "provider conflict")
        return new Response(null, { status: 409 });
    };
    hooks.deleted = () => {
      if (fault === "delete answer lost")
        throw new Error("private delete reply");
      if (fault === "late task") tasks();
    };
    hooks.intercept = (url: URL, init: RequestInit) => {
      if (
        fault === "row conflict" &&
        init.method === "DELETE" &&
        url.host === "storage.googleapis.com" &&
        decodeURIComponent(url.pathname).endsWith(key)
      )
        return new Response(null, { status: 412 });
    };
    const result = await removeNextPreviewQueue(options);
    if (["late task", "database retired with work"].includes(fault))
      expect(result).toMatchObject({
        state: "alert",
        reason: "database-retired-with-work",
      });
    else expect(result).toEqual(expectedUnknown);
    const sent = [
      "provider conflict",
      "delete answer lost",
      "row conflict",
      "late task",
    ].includes(fault);
    expect(removed).toEqual(sent ? [firstTopic] : []);
    expect(deleting).toBe(true);
    if (fault !== "late task")
      expect(JSON.parse(mock.storage.objects.get(key).text).status).toBe(
        "deleting"
      );
    expect(mock.storage.objects.get(next)).toEqual(other);
    expect(journals.uploads()).toHaveLength(
      fault === "authorization withdrawn" ? 0 : 1
    );
    const again = await removeNextPreviewQueue(options);
    expect(["unknown", "alert"]).toContain(again.state);
    expect(removed).toEqual(sent ? [firstTopic] : []);
    expect(mock.storage.objects.get(next)).toEqual(other);
    expect(journals.uploads()).toHaveLength(
      fault === "authorization withdrawn" ? 0 : 1
    );
  }, 30000);
}

test("every earlier intent must still link the drain to the exact surviving workers and queues", async () => {
  const { closed, journals } = queueRemovalFixture();
  const current = await closed();
  for (const topic of [firstTopic, laterTopic]) {
    expect(await removeNextPreviewQueue(current.options)).toEqual({
      state: "queue-removed",
      topic,
    });
  }
  const permissions = current.approvals.length;
  const first = current.journal(firstTopic);
  const second = current.journal(laterTopic);
  const history = first.live;
  const original = second.live.bytes;
  const entry = JSON.parse(new TextDecoder().decode(original));
  first.live = undefined;
  expect(await removeNextPreviewQueue(current.options)).toEqual(
    expectedUnknown
  );
  first.live = history;
  second.noncurrent.push("533");
  expect(await removeNextPreviewQueue(current.options)).toEqual(
    expectedUnknown
  );
  second.noncurrent.pop();
  const changed = {
    topic: firstTopic,
    workflow_id: "43772",
    head_sha: "e".repeat(40),
    before_digest: "d".repeat(64),
    after_digest: "e".repeat(64),
    drain_generation: "9023",
    previous_generation: "7312",
    closed_at: new Date(Date.parse(entry.closed_at) - 1000)
      .toISOString()
      .replace(/\.000Z$/, "Z"),
    observed_at: new Date(Date.now() + 300000).toISOString(),
  };
  for (const [field, value] of Object.entries(changed)) {
    second.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...entry, [field]: value })
    );
    expect(await removeNextPreviewQueue(current.options)).toEqual(
      expectedUnknown
    );
  }
  second.live.bytes = original;
  expect(current.approvals).toHaveLength(permissions);
  expect(current.removed).toEqual([firstTopic, laterTopic]);
  expect(journals.uploads()).toHaveLength(2);
  expect(await removeNextPreviewQueue(current.options)).toEqual({
    state: "queue-removed",
    topic: previewQueueTopics[2],
  });
}, 45000);

test("the publisher stop must still hold after the last task read", async () => {
  const { closed } = queueRemovalFixture();
  const current = await closed();
  const { options, removed, hooks, journal } = current;
  const intent = journal(firstTopic);
  let samples = 0;
  hooks.intercept = (url: URL) => {
    if (
      intent.live &&
      url.pathname.endsWith(`/${current.name(firstTopic)}/tasks`)
    ) {
      // The first sample corroborates the recorded intent. The next is
      // the provider's final check of the actual queue before deletion.
      if (++samples === 2) current.capture.stopped = false;
    }
  };
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  expect(current.capture.stopped).toBe(false);
  expect(intent.live).toBeDefined();
  expect(removed).toEqual([]);
  current.capture.stopped = true;
  expect((await removeNextPreviewQueue(options)).state).toBe("unknown");
  expect(removed).toEqual([]);
}, 60000);

for (const condition of [
  "permission",
  "publisher stop",
  "permission at the last task read",
]) {
  test(`losing ${condition} during the last provider inspection leaves the queue in place`, async () => {
    const { closed } = queueRemovalFixture();
    const current = await closed();
    const { options, removed, hooks, journal } = current;
    const intent = journal(firstTopic);
    let allowed = true;
    let samples = 0;
    hooks.approve = () => allowed;
    hooks.intercept = (url: URL) => {
      if (!intent.live) return;
      if (url.pathname.endsWith(`/${current.name(firstTopic)}/tasks`))
        samples++;
      if (condition === "permission at the last task read") {
        // The last listing follows the provider's own task check, while
        // corroborating the journal and the still-live stack under lease.
        if (samples === 3) allowed = false;
      } else if (samples >= 2 && url.pathname.endsWith("/approvals")) {
        if (condition === "permission") allowed = false;
        else current.capture.stopped = false;
      }
    };
    expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
    expect(allowed && current.capture.stopped).toBe(false);
    expect(intent.live).toBeDefined();
    expect(removed).toEqual([]);
    allowed = true;
    current.capture.stopped = true;
    expect((await removeNextPreviewQueue(options)).state).toBe("unknown");
    expect(removed).toEqual([]);
  }, 60000);
}

test("a marker read with a different body at the same pin cannot authorize deletion", async () => {
  const { closed, mock } = queueRemovalFixture();
  const current = await closed();
  const { options, removed, hooks, journal } = current;
  const marker = current.row(firstTopic);
  let changed = false;
  hooks.intercept = (url: URL) => {
    if (
      journal(firstTopic).live &&
      url.pathname.endsWith(encodeURIComponent(marker)) &&
      url.searchParams.get("alt") === "media"
    ) {
      const row = JSON.parse(mock.storage.objects.get(marker).text);
      changed = true;
      return Response.json({ ...row, instanceId: "changed" });
    }
  };
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  expect(changed).toBe(true);
  expect(removed).toEqual([]);
}, 60000);

test("the confirmed removal requires the original intent even after the queue is gone", async () => {
  const { closed } = queueRemovalFixture();
  const current = await closed();
  const { options, hooks, removed, journal } = current;
  hooks.deleted = () => {
    const record = journal(firstTopic).live;
    const original = JSON.parse(new TextDecoder().decode(record.bytes));
    const replacement = {
      ...original,
      run_id: String(Number(original.run_id) + 1),
    };
    record.bytes = new TextEncoder().encode(JSON.stringify(replacement));
  };
  expect(await removeNextPreviewQueue(options)).toEqual(expectedUnknown);
  expect(removed).toEqual([firstTopic]);
}, 60000);

test("the lease must still belong to this run after the last publisher check before writing the intent", async () => {
  const { closed, mock, journals } = queueRemovalFixture();
  const current = await closed();
  const { options, hooks, removed, run } = current;
  const lease = `${run.prefix}__lease__.json`;
  const queue = current.row(firstTopic);
  let underLease = 0;
  let lost = false;
  hooks.approve = () => {
    if (
      JSON.parse(mock.storage.objects.get(queue).text).status === "deleting"
    ) {
      underLease++;
    }
    return true;
  };
  const stopped = options.verifyPublishersStopped;
  const result = await removeNextPreviewQueue({
    ...options,
    async verifyPublishersStopped(
      permission: Readonly<Record<string, string>>
    ) {
      const confirmed = await stopped(permission);
      if (confirmed && underLease === 2 && !lost) {
        lost = mock.storage.objects.delete(lease);
      }
      return confirmed;
    },
  });
  expect(lost).toBe(true);
  expect(result).toEqual(expectedUnknown);
  expect(journals.uploads()).toHaveLength(0);
  expect(removed).toEqual([]);
}, 60000);
