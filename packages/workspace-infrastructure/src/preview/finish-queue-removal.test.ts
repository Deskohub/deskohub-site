import { expect, test } from "bun:test";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";

const { interruptedRemoval } = await import(
  new URL("./finish-queue-removal.test-utils.mjs", import.meta.url).href
);
const { finishInterruptedPreviewQueue, removeNextPreviewQueue } = await import(
  new URL("./remove-drained-queue.mjs", import.meta.url).href
);

test("a new approved run may finish the exact deleting marker after the queue is independently confirmed gone", async () => {
  const { mock, journals, current, topic, marker, again, calls, approvals } =
    await interruptedRemoval({ start: 1, merged: false });
  const request = {
    ...again,
    topic: previewQueueTopics.at(-1),
    markerGeneration: "5",
  };
  const key = current.row(topic);
  const original = structuredClone(mock.storage.objects);
  original.delete(key);
  expect((await removeNextPreviewQueue(request)).state).toBe("unknown");
  expect(await finishInterruptedPreviewQueue(request)).toEqual({
    state: "queue-marker-removed",
    topic,
  });
  expect(mock.storage.objects).toEqual(original);
  expect(journals.uploads()).toHaveLength(2);
  expect(current.removed).toEqual(previewQueueTopics.slice(0, 2));
  expect(approvals.length).toBeGreaterThan(1);
  expect(approvals[0]).toEqual({
    environment_id: current.desired.environment_id,
    head_sha: current.desired.version.head_sha,
    deployment_id: current.approvals[0].deployment_id,
    merged: false,
    closed_at: current.pr.closed_at,
    topic,
    queue: current.desired.resources.queues[topic],
    marker_generation: marker.generation,
    marker_digest: JSON.parse(
      new TextDecoder().decode(current.journal(topic).live.bytes)
    ).marker_digest,
    original_run_id: current.options.env.GITHUB_RUN_ID,
  });
  const deleted = [];
  for (const { url, method } of calls) {
    if (method === "GET") continue;
    if (url.host === "storage.googleapis.com") {
      if (method === "POST")
        expect(url.searchParams.get("name")).toBe(
          `${current.run.prefix}__lease__.json`
        );
      else if (method === "DELETE" && !url.pathname.endsWith("__lease__.json"))
        deleted.push(url);
      else expect(method).toBe("DELETE");
    } else expect(url.pathname.endsWith(":getIamPolicy")).toBe(true);
  }
  expect(deleted).toHaveLength(1);
  expect(decodeURIComponent(deleted[0].pathname).endsWith(key)).toBe(true);
  expect(deleted[0].searchParams.get("ifGenerationMatch")).toBe(
    marker.generation
  );
  expect((await finishInterruptedPreviewQueue(request)).state).toBe("unknown");
  expect(mock.storage.objects).toEqual(original);
  expect(await removeNextPreviewQueue(request)).toEqual({
    state: "queue-removed",
    topic: previewQueueTopics[2],
  });
}, 45000);

const { finishQueueMarker } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/queue-removal-controller.mjs",
    import.meta.url
  ).href
);

test("only a fresh protected run can inspect a marker after the original attempt finishes", async () => {
  const { current, previous, again, approvals, topic } =
    await interruptedRemoval();
  const original = { ...previous };
  const intent = current.journal(topic);
  const first = intent.live;
  const changes = [
    { status: "in_progress", conclusion: null },
    { head_sha: "a".repeat(40) },
    { run_attempt: 2 },
    { workflow_id: 999 },
    { conclusion: null },
  ];
  let entered = 0;
  const attempt = () =>
    finishQueueMarker(again, async () => {
      entered++;
      return undefined;
    });
  for (const change of changes) {
    Object.assign(previous, original, change);
    expect((await attempt()).state).toBe("unknown");
  }
  Object.assign(previous, original);
  intent.live = undefined;
  expect((await attempt()).state).toBe("unknown");
  intent.live = first;
  expect(approvals).toEqual([]);
  expect(entered).toBe(0);
  expect((await attempt()).state).toBe("unknown");
  expect(entered).toBe(1);
  expect(approvals).toHaveLength(1);
}, 30000);

test("a recovery request cannot trust stale generation, marker content or journal evidence", async () => {
  const { mock, current, topic, marker, again, approvals } =
    await interruptedRemoval();
  let called = false;
  const attempt = () =>
    finishQueueMarker(again, async () => {
      called = true;
      return undefined;
    });
  const saved = structuredClone(marker);
  marker.generation = "72900";
  expect((await attempt()).state).toBe("unknown");
  marker.generation = saved.generation;
  const row = JSON.parse(marker.text);
  for (const change of [
    { status: "created" },
    { instanceId: "unexpected" },
    { fqn: "nested" },
    { attr: { ...row.attr, queueId: "foreign" } },
  ]) {
    marker.text = JSON.stringify({ ...row, ...change });
    expect((await attempt()).state).toBe("unknown");
  }
  marker.text = saved.text;
  const entry = current.journal(topic);
  const live = entry.live;
  entry.softDeleted.push("42000");
  expect((await attempt()).state).toBe("unknown");
  entry.softDeleted.pop();
  const intent = JSON.parse(new TextDecoder().decode(live.bytes));
  for (const field of [
    "before_digest",
    "after_digest",
    "marker_digest",
    "marker_generation",
    "previous_generation",
  ]) {
    const replacement = field.endsWith("generation") ? "8902" : "b".repeat(64);
    entry.live = {
      ...live,
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...intent, [field]: replacement })
      ),
    };
    expect((await attempt()).state).toBe("unknown");
  }
  entry.live = live;
  expect(approvals).toEqual([]);
  expect(called).toBe(false);
  expect(mock.storage.objects.get(current.row(topic))).toEqual(saved);
}, 45000);

test.each([
  { merged: false, state: "wait", reason: "queue-draining" },
  { merged: true, state: "alert", reason: "database-retired-with-work" },
])(
  "a surviving queue with tasks reports $reason and keeps the marker",
  async ({ merged, state, reason }) => {
    const { mock, current, again, calls, approvals, topic } =
      await interruptedRemoval({ conflict: true, merged });
    const saved = structuredClone(mock.storage.objects);
    expect((await finishInterruptedPreviewQueue(again)).state).toBe("unknown");
    current.cloud.tasks.set(current.name(topic), { tasks: [{}] });
    expect(await finishInterruptedPreviewQueue(again)).toEqual(
      merged
        ? { state, reason }
        : {
            database: "present",
            closed_at: current.pr.closed_at,
            merged,
            state,
            reason,
          }
    );
    expect(approvals).toEqual([]);
    expect(mock.storage.objects).toEqual(saved);
    expect(
      calls.some(({ method }: { method: string }) => method === "DELETE")
    ).toBe(false);
    expect(current.removed).toHaveLength(1);
  },
  30000
);

test("every authority and all survivors are checked again after acquiring the recovery lease", async () => {
  const { mock, current, topic, marker, again, previous, calls, journals } =
    await interruptedRemoval();
  const lease = `${current.run.prefix}__lease__.json`;
  const key = current.row(topic);
  const later = "workspace-email-automation-unit";
  const saved = structuredClone(marker);
  const entry = current.journal(topic);
  const raw = entry.live;
  const survivor = mock.storage.objects.get(current.row(later));
  const pin = survivor.generation;
  const queue = current.name(later);
  const retired = current.name(topic);
  const changes = [
    () => {
      previous.run_attempt = 2;
      return true;
    },
    () => {
      current.pr.state = "open";
      return true;
    },
    () => {
      entry.live = undefined;
      return true;
    },
    () => {
      survivor.generation = "98765";
      return true;
    },
    () => {
      mock.storage.objects.delete(lease);
      return true;
    },
    () => {
      const recreated = { ...mock.resources.get(queue), name: retired };
      mock.resources.set(retired, recreated);
      current.cloud.queues.set(retired, recreated);
      return true;
    },
    () => {
      current.cloud.tasks.set(queue, { tasks: [{}] });
      return true;
    },
    () => "approved",
    () => {
      throw new Error("private provider text");
    },
  ];
  expect(
    (
      await finishInterruptedPreviewQueue({
        ...again,
        authorizeMarkerCleanup: undefined,
      })
    ).state
  ).toBe("unknown");
  for (const change of changes) {
    let inside = false;
    current.hooks.cleanup = () => {
      if (!mock.storage.objects.has(lease)) return true;
      inside = true;
      return change();
    };
    const result = await finishInterruptedPreviewQueue(again);
    expect(inside).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private");
    if (current.cloud.tasks.has(queue))
      expect(result).toEqual({
        state: "alert",
        reason: "database-retired-with-work",
      });
    else expect(result.state).toBe("unknown");
    expect(mock.storage.objects.get(key)).toEqual(saved);
    expect(mock.storage.objects.has(lease)).toBe(false);
    previous.run_attempt = 1;
    current.pr.state = "closed";
    entry.live = raw;
    survivor.generation = pin;
    mock.resources.delete(retired);
    current.cloud.queues.delete(retired);
    current.cloud.tasks.delete(queue);
  }
  expect(
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" && !url.pathname.endsWith("__lease__.json")
    )
  ).toEqual([]);
  expect(journals.uploads()).toHaveLength(1);
  expect(current.removed).toEqual([topic]);
}, 45000);

test("a lost response while forgetting the last marker cannot replay the state or cloud delete", async () => {
  const { current, mock, topic, again, calls, journals } =
    await interruptedRemoval({ start: previewQueueTopics.length - 1 });
  const key = current.row(topic);
  const request = async (input: string, init: RequestInit) => {
    const response = await again.request(input, init);
    if (
      init.method === "DELETE" &&
      decodeURIComponent(new URL(input).pathname).endsWith(key)
    )
      throw new Error("response lost");
    return response;
  };
  expect(
    (await finishInterruptedPreviewQueue({ ...again, request })).state
  ).toBe("unknown");
  expect(mock.storage.objects.has(key)).toBe(false);
  expect((await finishInterruptedPreviewQueue(again)).state).toBe("unknown");
  expect(await removeNextPreviewQueue(again)).toEqual({
    state: "queues-removed",
  });
  expect(current.removed).toEqual(previewQueueTopics);
  expect(journals.uploads()).toHaveLength(previewQueueTopics.length);
  expect(
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" && !url.pathname.endsWith("__lease__.json")
    )
  ).toHaveLength(1);
}, 45000);

test("late withdrawal during recovery preserves the original deleting marker and the surviving rows", async () => {
  const { mock, current, topic, marker, again, calls } =
    await interruptedRemoval();
  const lease = `${current.run.prefix}__lease__.json`;
  const key = current.row(topic);
  const original = structuredClone(marker);
  for (const fault of [
    "permission",
    "publisher stop",
    "during survivor reads",
    "publisher at final read",
  ]) {
    let permitted = true;
    let altered = false;
    let reviewed = false;
    current.hooks.cleanup = () => permitted;
    current.hooks.during = (url: URL) => {
      if (!mock.storage.objects.has(lease)) return;
      if (url.pathname.endsWith("/approvals")) reviewed = true;
      if (!reviewed) return;
      const readingSurvivor =
        url.searchParams.get("alt") === "media" &&
        decodeURIComponent(url.pathname).endsWith(
          current.row(previewQueueTopics[1])
        );
      if (fault === "permission") permitted = false;
      if (fault === "publisher stop") current.capture.stopped = false;
      if (readingSurvivor && fault === "during survivor reads")
        permitted = false;
      if (readingSurvivor && fault === "publisher at final read")
        current.capture.stopped = false;
      if (!permitted || !current.capture.stopped) altered = true;
    };
    expect((await finishInterruptedPreviewQueue(again)).state, fault).toBe(
      "unknown"
    );
    expect(altered, fault).toBe(true);
    expect(mock.storage.objects.get(key), fault).toEqual(original);
    expect(mock.storage.objects.has(lease)).toBe(false);
    current.capture.stopped = true;
  }
  expect(
    calls.filter(
      ({ method, url }: { method: string; url: URL }) =>
        method === "DELETE" && decodeURIComponent(url.pathname).endsWith(key)
    )
  ).toEqual([]);
  expect(current.removed).toEqual([topic]);
}, 60000);

test("recovery requires separate access to the removal journal before inspecting its history", async () => {
  const { current, again, calls, topic } = await interruptedRemoval();
  for (const journalAccessToken of [
    again.receiptAccessToken,
    again.sandboxAccessToken,
    again.approvalAccessToken,
  ]) {
    expect(
      (await finishInterruptedPreviewQueue({ ...again, journalAccessToken }))
        .state
    ).toBe("unknown");
  }
  expect(
    calls.filter(
      ({ url }: { url: URL }) =>
        url.searchParams.get("prefix")?.startsWith("preview-queue-removals/") ||
        decodeURIComponent(url.pathname).includes("/o/preview-queue-removals/")
    )
  ).toEqual([]);
  expect(current.removed).toEqual([topic]);
}, 30000);
