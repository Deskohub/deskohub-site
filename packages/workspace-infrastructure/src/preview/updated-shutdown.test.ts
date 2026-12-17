import { expect, test } from "bun:test";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";

const { preparingShutdown } = await import(
  new URL("./updated-shutdown.test-utils.mjs", import.meta.url).href
);
const { withdrawPreviewFrontend, closePreviewApi } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { recordPreviewDrain, verifyClosedPreviewDrain } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs",
    import.meta.url
  ).href
);

test("an updated environment can drain and close on its current deployment with the original revisions retained", async () => {
  const clean = await preparingShutdown();
  const { options, permissions, backlog, capture, close, writes } = clean();
  backlog(true);
  expect(await withdrawPreviewFrontend(options)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });
  expect(
    new Set(permissions.map((item: { action: string }) => item.action))
  ).toEqual(new Set(["api", "frontend"]));
  expect(await retirePreviewQueue(options)).toMatchObject({
    state: "wait",
    reason: "queue-draining",
  });
  expect(writes).toHaveLength(2);
  backlog(false);
  expect((await recordPreviewDrain(options)).state).toBe("unknown");
  for (const topic of previewQueueTopics) {
    expect(await retirePreviewQueue(options)).toEqual({
      state: "enqueue-revoked",
      topic,
    });
  }
  expect(await recordPreviewDrain(options)).toEqual({
    state: "drain-recorded",
  });
  expect(capture.uploads).toBe(1);
  expect(capture.confirmations).toBe(1);
  close(true);
  expect(await verifyClosedPreviewDrain(options)).toEqual({
    state: "verified",
    merged: true,
    database: "absent",
  });
}, 150000);

test("the approved rollout is required at shutdown even when every service still looks healthy", async () => {
  const clean = await preparingShutdown();
  const tamper = (
    value: { live: { bytes: Uint8Array } },
    field: string,
    replacement: string
  ) => {
    const entry = JSON.parse(new TextDecoder().decode(value.live.bytes));
    value.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...entry, [field]: replacement })
    );
  };
  for (const fault of [
    "no records",
    "one credential",
    "shared credentials",
    "old stage",
    "new writer",
    "earlier step",
    "replaced worker",
    "missing revision",
    "interrupted row",
    "late history",
    "late shutdown",
  ]) {
    const {
      options,
      progress,
      journal,
      live,
      old,
      row,
      writes,
      mutations,
      now,
      capture,
      entry,
    } = clean();
    const attempt = { ...options };
    let restore = () => {};
    let checked = false;
    switch (fault) {
      case "no records":
        delete attempt.changeAccessToken;
        delete attempt.progressAccessToken;
        attempt.updated = true;
        attempt.history = [];
        break;
      case "one credential":
        delete attempt.progressAccessToken;
        break;
      case "shared credentials":
        attempt.progressAccessToken = attempt.changeAccessToken;
        break;
      case "old stage":
        tamper(progress("publishing"), "stage_digest", "1".repeat(64));
        break;
      case "new writer":
        tamper(progress("publishing"), "run_id", "3939");
        break;
      case "earlier step":
        progress("api").softDeleted.push("92743");
        break;
      case "replaced worker":
        live("scheduler-worker").service.etag = '"replaced"';
        break;
      case "missing revision": {
        const [name, revision] = old.entries().next().value;
        old.delete(name);
        restore = () => old.set(name, revision);
        break;
      }
      case "interrupted row": {
        const selected = row("tasks-worker");
        selected.text = JSON.stringify({
          ...JSON.parse(selected.text),
          old: null,
        });
        break;
      }
      case "late history":
      case "late shutdown":
        now.during = (url: URL, init: RequestInit) => {
          if (
            !checked &&
            entry("__lease__") &&
            url.pathname.endsWith("/approvals") &&
            init.method === "GET"
          ) {
            checked = true;
            if (fault === "late history") journal.softDeleted.push("992244");
            else capture.allowed = false;
          }
        };
        break;
    }
    expect((await withdrawPreviewFrontend(attempt)).state, fault).toBe(
      "unknown"
    );
    restore();
    expect(writes, fault).toEqual([]);
    if (fault.startsWith("late")) expect(checked, fault).toBe(true);
    else expect(mutations, fault).toEqual([]);
  }
}, 150000);

test("an unmerged closure verifies the same updated drain only while its full publication is intact", async () => {
  const clean = await preparingShutdown();
  const { drain, close, progress, options, capture, writes } = clean();
  await drain();
  close(false);
  expect(await verifyClosedPreviewDrain(options)).toEqual({
    state: "verified",
    merged: false,
    database: "present",
  });
  const count = writes.length;
  const published = progress("publishing");
  published.noncurrent.push("77123");
  expect((await verifyClosedPreviewDrain(options)).state).toBe("unknown");
  published.noncurrent.length = 0;
  capture.stopped = false;
  expect((await verifyClosedPreviewDrain(options)).state).toBe("unknown");
  expect(writes).toHaveLength(count);
}, 150000);
