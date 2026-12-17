import { expect, test } from "bun:test";
import {
  previewEnvironmentState,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { drainFixture } = await import(
  new URL("./preview-drain.test-utils.mjs", import.meta.url).href
);
const { recordPreviewDrain, verifyClosedPreviewDrain } =
  await previewAction("drain-controller");
const { queueName } = await previewAction("queue.test-utils");

const recorded = { state: "drain-recorded" };
const planned = (merged: boolean) => ({
  state: "verified",
  merged,
  database: merged ? "absent" : "present",
});
const alert = { state: "alert", reason: "database-retired-with-work" };

test("two same-head previews hand off distinct drains across a merge and a close with the branch kept", async () => {
  const { mock, suite, forPr } = drainFixture();
  const first = forPr(1);
  const sibling = forPr(2);
  expect(first.pr.head.sha).toBe(sibling.pr.head.sha);
  await Promise.all([first.drain(), sibling.drain()]);
  const before = mock.writes.length;
  const results = await Promise.all([
    recordPreviewDrain(first.options),
    recordPreviewDrain(sibling.options),
  ]);
  expect(results).toEqual([recorded, recorded]);
  for (const candidate of [first, sibling]) {
    expect(candidate.capture.uploads).toBe(1);
    expect(candidate.capture.approvals.length).toBeGreaterThan(0);
    const row = JSON.parse(candidate.record.live().bytes);
    expect(row.pr_number).toBe(String(candidate.pr.number));
    expect(row.environment_id).toBe(candidate.desired.environment_id);
    expect(row.controller_sha).toBe(candidate.options.env.GITHUB_WORKFLOW_SHA);
    expect(row.run_id).toBe(candidate.options.env.GITHUB_RUN_ID);
    expect(row.head_sha).toBe(candidate.pr.head.sha);
    expect(row.evidence_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate.record.live().bytes).not.toContain("https://");
    expect(candidate.record.live().bytes).not.toContain("Bearer ");
    expect(candidate.record.live().bytes).not.toContain("neondb");
    expect(candidate.record.live().bytes).not.toContain("stub-");
    expect((await recordPreviewDrain(candidate.options)).state).toBe("unknown");
    expect(candidate.capture.uploads).toBe(1);
    expect((await verifyClosedPreviewDrain(candidate.options)).state).toBe(
      "unknown"
    );
  }
  expect(first.record.live().bytes).not.toBe(sibling.record.live().bytes);
  first.close();
  sibling.close(false);
  const start = first.calls.length;
  expect(await verifyClosedPreviewDrain(first.options)).toEqual(planned(true));
  expect(await verifyClosedPreviewDrain(sibling.options)).toEqual(
    planned(false)
  );
  expect(
    first.calls
      .slice(start)
      .every(
        ({ url }: { url: URL }) =>
          !url.pathname.includes("connection_uri") &&
          !url.pathname.includes(":access") &&
          !url.pathname.includes("/endpoints") &&
          !url.hostname.endsWith("vercel.app")
      )
  ).toBe(true);
  const changed = suite.approvals[1];
  const saved = changed.vercel_deployment_id;
  changed.vercel_deployment_id = "dpl_OtherReleasedPreview";
  expect(await verifyClosedPreviewDrain(first.options)).toEqual(planned(true));
  expect((await verifyClosedPreviewDrain(sibling.options)).state).toBe(
    "unknown"
  );
  changed.vercel_deployment_id = saved;
  const row = mock.storage.objects.get(
    `${first.run.prefix}${previewServiceInvokerLogicalIds["tasks-worker"]}.json`
  );
  row.generation = "77777777777777";
  expect((await verifyClosedPreviewDrain(first.options)).state).toBe("unknown");
  expect(await verifyClosedPreviewDrain(sibling.options)).toEqual(
    planned(false)
  );
  expect(mock.writes).toHaveLength(before);
}, 45000);

test("empty queues after close never replace proof from before the database disappeared", async () => {
  const { mock, forPr } = drainFixture();
  const current = forPr(1);
  await current.drain();
  current.close();
  const from = mock.calls.length;
  expect((await verifyClosedPreviewDrain(current.options)).state).toBe(
    "unknown"
  );
  expect((await recordPreviewDrain(current.options)).state).toBe("unknown");
  expect(current.capture.uploads).toBe(0);
  mock.sandbox.queues.tasks.set(
    queueName(current.desired, previewQueueTopics[0]),
    { tasks: [{}] }
  );
  expect(await verifyClosedPreviewDrain(current.options)).toEqual(alert);
  expect(
    mock.calls
      .slice(from)
      .every(({ url }: { url: URL }) => !url.pathname.endsWith(":setIamPolicy"))
  ).toBe(true);
}, 30000);

test("recording needs current authority and quiet evidence before and after the conditional upload", async () => {
  const { mock, forPr } = drainFixture();
  const candidate = forPr(1);
  const { run, options, capture, hooks } = candidate;
  await candidate.drain();
  const before = mock.writes.length;
  for (const key of ["authorizeDrain", "verifyPublishersStopped"]) {
    for (const value of [
      undefined,
      true,
      async () => false,
      async () => "ok",
      async () => {
        throw new Error("private");
      },
    ]) {
      const result = await recordPreviewDrain({ ...options, [key]: value });
      expect(result.state).toBe("unknown");
      expect(JSON.stringify(result)).not.toContain("private");
    }
  }
  let bound = false;
  let received = false;
  await recordPreviewDrain({
    ...options,
    authorizeDrain: function (this: unknown, ...args: unknown[]) {
      bound = this !== undefined;
      received = args.length === 1 && Object.isFrozen(args[0]);
      return false;
    },
  });
  expect(received).toBe(true);
  expect(bound).toBe(false);
  const queue = queueName(run.desired, previewQueueTopics[1]);
  const tasks = mock.sandbox.queues.tasks;
  tasks.set(queue, { tasks: [{}] });
  expect((await recordPreviewDrain(options)).state).toBe("wait");
  tasks.delete(queue);
  run.lease.acquired = false;
  expect((await recordPreviewDrain(options)).state).toBe("unknown");
  run.lease.acquired = true;
  const changed = await recordPreviewDrain({
    ...options,
    authorizeDrain: async () => {
      capture.stopped = false;
      return true;
    },
  });
  expect(changed.state).toBe("unknown");
  capture.stopped = true;
  expect(capture.uploads).toBe(0);
  hooks.upload = ({ apply }: { apply: () => { generation: string } }) => {
    const { generation } = apply();
    tasks.set(queue, { tasks: [{}] });
    return Response.json({
      bucket: previewEnvironmentState.bucket,
      name: candidate.key,
      generation,
    });
  };
  expect((await recordPreviewDrain(options)).state).not.toBe("drain-recorded");
  tasks.delete(queue);
  expect(capture.uploads).toBe(1);
  expect((await recordPreviewDrain(options)).state).toBe("unknown");
  expect(capture.uploads).toBe(1);
  expect(mock.writes).toHaveLength(before);
}, 30000);

test("the stored snapshot must precede closure and agree with both fresh inspections", async () => {
  const { mock, forPr } = drainFixture();
  const candidate = forPr(1);
  const { options, record, pr, run, capture } = candidate;
  await candidate.drain();
  expect(await recordPreviewDrain(options)).toEqual(recorded);
  candidate.close();
  const inspect = () => verifyClosedPreviewDrain(options);
  expect(await inspect()).toEqual(planned(true));
  const created = capture.creation;
  const closed = pr.closed_at;
  const original = record.live().bytes;
  for (const date of [
    closed,
    new Date(Date.parse(closed) + 120_000).toISOString(),
    undefined,
  ]) {
    capture.creation = date;
    expect((await inspect()).state).toBe("unknown");
  }
  capture.creation = created;
  for (const [field, replacement] of Object.entries({
    head_sha: "c".repeat(40),
    approval_digest: "8".repeat(64),
    evidence_digest: "8".repeat(64),
    workflow_id: "807635",
    build_generation: "879455",
  })) {
    const row = JSON.parse(original);
    row[field] = replacement;
    record.live().bytes = JSON.stringify(row);
    expect((await inspect()).state).toBe("unknown");
  }
  record.live().bytes = original;
  const name = queueName(run.desired, previewQueueTopics[0]);
  const policy = mock.sandbox.queues.queuePolicies.get(name);
  const saved = policy.etag;
  policy.etag = "AAc=";
  expect((await inspect()).state).toBe("unknown");
  policy.etag = saved;
  expect(await inspect()).toEqual(planned(true));
  const denied = {
    ...options,
    request: (url: string, init: RequestInit) =>
      url.endsWith("/approvals")
        ? Response.json([])
        : options.request(url, init),
  };
  expect((await verifyClosedPreviewDrain(denied)).state).toBe("unknown");
  run.lease.acquired = false;
  expect((await inspect()).state).toBe("unknown");
  run.lease.acquired = true;
  const head = pr.head.sha;
  pr.head.sha = "b".repeat(40);
  expect((await inspect()).state).toBe("unknown");
  pr.head.sha = head;
  const first = record.live();
  const get = record.object;
  let media = 0;
  record.object = (url: URL) => {
    if (url.searchParams.get("alt") === "media" && ++media === 2) {
      first.generation = "808101";
    }
    return get(url);
  };
  expect((await inspect()).state).toBe("unknown");
  expect(media).toBe(2);
  expect(capture.uploads).toBe(1);
}, 45000);

test("a missing upload reply can only be resolved by a new read of the original evidence", async () => {
  const { mock, forPr } = drainFixture();
  const candidate = forPr(1);
  const { options, capture, run, hooks } = candidate;
  await candidate.drain();
  const from = mock.writes.length;
  hooks.upload = ({ apply }: { apply: () => unknown }) => {
    apply();
    throw new Error("private provider details");
  };
  expect(await recordPreviewDrain(options)).toEqual({
    state: "unknown",
    reason: "drain-unverified",
  });
  expect((await recordPreviewDrain(options)).state).toBe("unknown");
  expect(capture.uploads).toBe(1);
  candidate.close();
  expect(await verifyClosedPreviewDrain(options)).toEqual(planned(true));
  const name = queueName(run.desired, previewQueueTopics[0]);
  mock.sandbox.queues.tasks.set(name, { tasks: [{}] });
  expect(await verifyClosedPreviewDrain(options)).toEqual(alert);
  mock.sandbox.queues.tasks.delete(name);
  const get = candidate.record.object;
  let media = 0;
  candidate.record.object = (url: URL) => {
    if (url.searchParams.get("alt") === "media" && ++media === 2) {
      mock.sandbox.queues.tasks.set(name, { tasks: [{}] });
    }
    return get(url);
  };
  expect(await verifyClosedPreviewDrain(options)).toEqual(alert);
  expect(mock.writes).toHaveLength(from);
  expect(capture.uploads).toBe(1);
}, 30000);
