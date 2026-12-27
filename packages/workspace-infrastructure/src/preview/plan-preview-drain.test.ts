import { expect, test } from "bun:test";
import {
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import {
  onLastRead,
  type TransportCall,
  versionsOf,
} from "./preview-review-observations.test-utils";

const { planPreviewDrain } = await import(
  new URL("./plan-preview-drain.mjs", import.meta.url).href
);
const {
  assertSafeOpenDrainOutput,
  freshDispatchInput,
  invalidOpenDrainInputs,
  openDrainReaderInput,
} = await import(
  new URL("./plan-preview-drain.test-utils.mjs", import.meta.url).href
);
const { firstPreviewClosure } = await import(
  new URL("./first-preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { preparingShutdown } = await import(
  new URL("./updated-shutdown.test-utils.mjs", import.meta.url).href
);
const { drainFixture } = await import(
  new URL("./preview-drain.test-utils.mjs", import.meta.url).href
);
const { observeTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { withdrawPreviewFrontend, closePreviewApi } = await import(
  new URL("./stop-preview-admission.mjs", import.meta.url).href
);
const { retirePreviewQueue } = await import(
  new URL("./retire-preview-queue.mjs", import.meta.url).href
);
const { recordPreviewDrain } = await previewAction("drain-controller");
const { queueName } = await previewAction("queue.test-utils");
const { evidenceDigest } = await previewAction("inventory-evidence");

type PublisherCheck = (
  target: Record<string, string>
) => Promise<boolean | string | undefined>;

type DrainSource = {
  env: Record<string, string>;
  credentials: Record<string, string>;
  workflowId: string;
  neonProjectId: string;
  request: (target: string, init?: RequestInit) => Promise<Response>;
  connectCoordinator: () => Promise<object>;
  approvalAccessToken: string;
  sandboxAccessToken: string;
  receiptAccessToken: string;
  verifyPublishersStopped: PublisherCheck;
  changeAccessToken?: string;
  progressAccessToken?: string;
  bindingJournalToken?: string;
};

async function planReadOnly(
  source: DrainSource,
  onRead?: (call: TransportCall) => Response | undefined,
  verifyPublishersStopped?: PublisherCheck
) {
  const transport = observeTransport(source.request, onRead);
  const stops: Record<string, string>[] = [];
  const check = verifyPublishersStopped ?? source.verifyPublishersStopped;
  const input = openDrainReaderInput(source, {
    request: transport.request,
    verifyPublishersStopped: async (target: Record<string, string>) => {
      expect(Object.isFrozen(target)).toBe(true);
      expect(Object.keys(target).sort()).toEqual([
        "deployment_id",
        "environment_id",
        "head_sha",
      ]);
      stops.push(target);
      return check(target);
    },
  });
  const result = await planPreviewDrain(input);
  assertSafeOpenDrainOutput(result);
  expect(transport.writes).toBeEmpty();
  return { result, transport, stops };
}

test.each([
  ["standalone", false],
  ["installed", true],
])(
  "%s previews keep their drain evidence across review jobs after admission closes",
  async (_, installed) => {
    const closure = await firstPreviewClosure({ merged: true, installed });
    const { options, original, capture, sibling, close } = closure;
    const mock = original.mock;

    // Strictly after BOTH admission withdrawals: open and frontend-withdrawn refuse with zero writes.
    const writesBeforeOpen = mock.writes.length;
    expect((await planReadOnly(options)).result.state).toBe("refused");
    expect(mock.writes).toHaveLength(writesBeforeOpen);

    expect(await withdrawPreviewFrontend(options)).toEqual({
      state: "frontend-withdrawn",
    });
    const writesAfterFrontend = mock.writes.length;
    expect((await planReadOnly(options)).result.state).toBe("refused");
    expect(mock.writes).toHaveLength(writesAfterFrontend);

    expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });

    // Advise each remaining canonical topic in order, checking real attestation and zero writes.
    for (const topic of previewQueueTopics) {
      const writesBeforeStep = mock.writes.length;
      const { result, stops } = await planReadOnly(options);
      expect(result, topic).toEqual({ state: "retire-queue-grant", topic });
      expect(stops.length).toBeGreaterThanOrEqual(3);
      expect(mock.writes).toHaveLength(writesBeforeStep);

      expect(await retirePreviewQueue(options), topic).toEqual({
        state: "enqueue-revoked",
        topic,
      });
    }

    // All enqueue grants withdrawn and drain history unused -> record-drain.
    const writesBeforeRecord = mock.writes.length;
    const ready = await planReadOnly(options);
    expect(ready.result).toEqual({ state: "record-drain" });
    expect(ready.stops.length).toBeGreaterThanOrEqual(3);
    expect(mock.writes).toHaveLength(writesBeforeRecord);
    expect(capture.uploads).toBe(0);
    expect(capture.confirmations).toBe(0);

    // Record drain through the real controller, then confirm drain-recorded on same and fresh dispatches.
    expect(await recordPreviewDrain(options)).toEqual({
      state: "drain-recorded",
    });
    expect(capture.uploads).toBe(1);
    expect(capture.confirmations).toBe(1);

    const recorded = await planReadOnly(options);
    expect(recorded.result).toEqual({ state: "drain-recorded" });
    expect(recorded.stops.length).toBeGreaterThanOrEqual(3);

    const fresh = freshDispatchInput(options, {
      runId: "9501",
      workflowSha: "e".repeat(40),
    });
    const freshAdvice = await planReadOnly(fresh);
    expect(freshAdvice.result).toEqual({ state: "drain-recorded" });
    expect(freshAdvice.stops.length).toBeGreaterThanOrEqual(3);

    // A worker still needs its pinned version after the last publisher check.
    if (installed) {
      const { record } = closure.journey.publication.provisioned;
      const secret = mock.sandbox.secrets.get(record.identity.name);
      const version = secret.versions.versions[0];
      const saved = version.etag;
      let checks = 0;
      const changed = await planReadOnly(options, undefined, async (target) => {
        if (++checks === recorded.stops.length) version.etag = '"changed"';
        return options.verifyPublishersStopped(target);
      });
      version.etag = saved;
      expect(checks).toBe(recorded.stops.length);
      expect(changed.result.state).toBe("refused");
    }

    // Installed vs standalone reader separation holds.
    if (installed) {
      const withoutBinding = openDrainReaderInput(options);
      delete withoutBinding.bindingJournalToken;
      expect((await planPreviewDrain(withoutBinding)).state).toBe("refused");
    } else {
      const withBinding = openDrainReaderInput(options, {
        bindingJournalToken: "synthetic-unexpected-binding-reader",
      });
      expect((await planPreviewDrain(withBinding)).state).toBe("refused");
    }

    // Never claims closure once the PR closes; sibling stays published.
    await close();
    const afterClose = await planReadOnly(options);
    expect(afterClose.result.state).toBe("refused");
    expect((await sibling.observe()).state).toBe("observed");
    expect(capture.uploads).toBe(1);
    expect(capture.confirmations).toBe(1);
  },
  240000
);

test("guides an updated preview through grant retirement, recording, and fresh dispatch agreement", async () => {
  const clean = await preparingShutdown();
  const { options, progress, writes, capture, record, confirmation } = clean();

  expect(await withdrawPreviewFrontend(options)).toEqual({
    state: "frontend-withdrawn",
  });
  expect(await closePreviewApi(options)).toEqual({ state: "api-closed" });

  // Omitting update journals on an updated preview refuses.
  const withoutUpdateTokens = openDrainReaderInput(options);
  delete withoutUpdateTokens.changeAccessToken;
  delete withoutUpdateTokens.progressAccessToken;
  expect((await planPreviewDrain(withoutUpdateTokens)).state).toBe("refused");

  const writesBefore = writes.length;
  for (const topic of previewQueueTopics) {
    const advice = await planReadOnly(options);
    expect(advice.result, topic).toEqual({
      state: "retire-queue-grant",
      topic,
    });
    expect(await retirePreviewQueue(options), topic).toEqual({
      state: "enqueue-revoked",
      topic,
    });
  }

  expect((await planReadOnly(options)).result).toEqual({
    state: "record-drain",
  });
  expect(writes).toHaveLength(writesBefore + previewQueueTopics.length);

  expect(await recordPreviewDrain(options)).toEqual({
    state: "drain-recorded",
  });
  expect(capture.uploads).toBe(1);
  expect(capture.confirmations).toBe(1);

  expect((await planReadOnly(options)).result).toEqual({
    state: "drain-recorded",
  });
  const fresh = freshDispatchInput(options, {
    runId: "9601",
    workflowSha: "d".repeat(40),
  });
  expect((await planReadOnly(fresh)).result).toEqual({
    state: "drain-recorded",
  });

  // A valid confirmation must already exist at the time of review.
  const confirmed = capture.confirmed;
  capture.confirmed = new Date(Date.now() + 60_000).toISOString();
  expect((await planReadOnly(options)).result.state).toBe("refused");
  capture.confirmed = confirmed;

  // Keep the receipt and its confirmation consistent. Draining the earlier
  // publication cannot prove that the current one has stopped.
  const published = progress("publishing");
  const publication = JSON.parse(
    new TextDecoder().decode(published.live.bytes)
  );
  const receipt = record.live();
  const proof = confirmation.live();
  const originalReceipt = receipt.bytes;
  const originalProof = proof.bytes;
  const beforePublication = {
    ...JSON.parse(originalReceipt),
    observed_at: new Date(
      Date.parse(publication.observed_at) - 1
    ).toISOString(),
  };
  receipt.bytes = JSON.stringify(beforePublication);
  proof.bytes = JSON.stringify({
    ...JSON.parse(originalProof),
    receipt_digest: evidenceDigest(beforePublication),
  });
  expect((await planReadOnly(options)).result.state).toBe("refused");
  receipt.bytes = originalReceipt;
  proof.bytes = originalProof;
  expect((await planReadOnly(options)).result).toEqual({
    state: "drain-recorded",
  });

  // Tampered publication history invalidates drain-recorded with zero writes.
  published.noncurrent.push("88123");
  expect((await planReadOnly(options)).result.state).toBe("refused");
  published.noncurrent.length = 0;
  expect((await planReadOnly(options)).result).toEqual({
    state: "drain-recorded",
  });
}, 180000);

test("reports queue-draining and build-owned waits and prioritizes database-retired-with-work alert", async () => {
  const { mock, forPr } = drainFixture();
  const current = forPr(1);
  await current.drain(0);
  const { options, desired, capture } = current;
  const firstQueue = queueName(desired, previewQueueTopics[0]);
  const tasks = mock.sandbox.queues.tasks;
  const writesBefore = mock.writes.length;

  // Pending task with present database -> queue-draining wait.
  tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/task-1` }] });
  expect((await planReadOnly(options)).result).toEqual({
    state: "wait",
    reason: "queue-draining",
  });

  // Claimed build with present database -> build-owned wait.
  tasks.delete(firstQueue);
  const buildEntry = current.run.candidate.entry;
  const savedOwner = buildEntry.record.owner;
  buildEntry.record.owner = {
    run_id: "999",
    run_attempt: "1",
    workflow_sha: "c".repeat(40),
    head_sha: desired.version.head_sha,
  };
  expect((await planReadOnly(options)).result).toEqual({
    state: "wait",
    reason: "build-owned",
  });

  // Pending task + retired database -> alert beats build-owned and failed verifyPublishersStopped.
  tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/task-2` }] });
  capture.retired = true;
  capture.stopped = false;
  expect((await planReadOnly(options)).result).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  // Alert also wins when database disappears with pending work mid-plan during recheck.
  buildEntry.record.owner = savedOwner;
  tasks.delete(firstQueue);
  capture.retired = false;
  capture.stopped = true;
  let tripped = false;
  const midPlanAlert = await planReadOnly(options, (call) => {
    if (!tripped && call.host === "api.vercel.com") {
      tripped = true;
      capture.retired = true;
      tasks.set(firstQueue, {
        tasks: [{ name: `${firstQueue}/tasks/task-3` }],
      });
    }
    return undefined;
  });
  expect(midPlanAlert.result).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  // Retired database without pending work refuses cleanly.
  tasks.delete(firstQueue);
  expect((await planReadOnly(options)).result.state).toBe("refused");
  expect(mock.writes).toHaveLength(writesBefore);
}, 120000);

test("rejects malformed, proxy, getter, extra, colliding, and untrusted inputs before I/O and snapshots synchronously", async () => {
  const { forPr } = drainFixture();
  const current = forPr(1);
  await current.drain(0);

  let ioCalls = 0;
  let getterCalls = 0;
  const counted = openDrainReaderInput(current.options, {
    request: async () => {
      ioCalls += 1;
      throw new Error("must not call request");
    },
    connectCoordinator: async () => {
      ioCalls += 1;
      throw new Error("must not connect coordinator");
    },
    verifyPublishersStopped: async () => {
      ioCalls += 1;
      return true;
    },
  });

  // Mode off refuses as mode-off before I/O.
  const modeOff = await planPreviewDrain({
    ...counted,
    env: { ...counted.env, WORKSPACE_PREVIEW_MODE: "off" },
  });
  assertSafeOpenDrainOutput(modeOff);
  expect(modeOff).toEqual({ state: "refused", reason: "mode-off" });

  for (const [label, bad] of invalidOpenDrainInputs(counted, () => {
    getterCalls += 1;
  })) {
    const outcome = await planPreviewDrain(bad);
    assertSafeOpenDrainOutput(outcome);
    expect(outcome.state, label).toBe("refused");
  }
  expect(ioCalls).toBe(0);
  expect(getterCalls).toBe(0);

  // Synchronous snapshot: mutating input/env/credentials after call cannot alter the in-flight plan.
  const mutable = openDrainReaderInput(current.options);
  const pending = planPreviewDrain(mutable);
  mutable.env.WORKSPACE_PREVIEW_MODE = "off";
  mutable.env.PR_NUMBER = "999";
  mutable.credentials.GH_TOKEN = "tampered";
  mutable.receiptAccessToken = mutable.sandboxAccessToken;
  mutable.verifyPublishersStopped = async () => false;
  const settled = await pending;
  assertSafeOpenDrainOutput(settled);
  expect(settled).toEqual({
    state: "retire-queue-grant",
    topic: previewQueueTopics[0],
  });
}, 120000);

test("refuses unverified publishers, missing human approval, partial or tampered drain artifacts, and mid-flight drift with zero writes", async () => {
  const { mock, forPr } = drainFixture();
  const current = forPr(1);
  await current.drain(0);
  const {
    options,
    desired,
    record,
    confirmation,
    confirmationKey,
    capture,
    pr,
  } = current;
  const writesBefore = mock.writes.length;

  // 0. Existing drain history while queue grants remain refuses.
  const savedBeforeGrants = [...record.versions];
  record.versions.push({
    generation: "699",
    bytes: "{}",
    softDeleted: true,
  });
  expect((await planReadOnly(options)).result.state).toBe("refused");
  record.versions.length = 0;
  record.versions.push(...savedBeforeGrants);

  for (const topic of previewQueueTopics) {
    expect(await retirePreviewQueue(options), topic).toEqual({
      state: "enqueue-revoked",
      topic,
    });
  }
  const writesAfterGrants = mock.writes.length;
  expect(writesAfterGrants).toBeGreaterThan(writesBefore);

  // 1. Real verifyPublishersStopped attestation is required (false, non-boolean, throw all refuse).
  const invalidChecks: PublisherCheck[] = [
    async () => false,
    async () => "true",
    async () => undefined,
    async () => {
      throw new Error("attestation failed");
    },
  ];
  for (const check of invalidChecks) {
    const outcome = await planReadOnly(options, undefined, check);
    expect(outcome.result.state).toBe("refused");
  }

  // 2. Human-reviewed protected environment approval is required before advice.
  const unapproved = await planReadOnly(options, (call) =>
    call.host === "api.github.com" && call.path.endsWith("/approvals")
      ? Response.json([])
      : undefined
  );
  expect(unapproved.result.state).toBe("refused");

  // 3. Soft-deleted receipt history while quiet refuses (never replays as record-drain).
  const savedSoft = [...record.versions];
  record.versions.push({
    generation: "700",
    bytes: "{}",
    softDeleted: true,
  });
  expect((await planReadOnly(options)).result.state).toBe("refused");
  record.versions.length = 0;
  record.versions.push(...savedSoft);

  // 4. Record the real drain, then verify partial/tampered/changed evidence all refuse.
  expect(await recordPreviewDrain(options)).toEqual({
    state: "drain-recorded",
  });
  const baseline = await planReadOnly(options);
  expect(baseline.result).toEqual({ state: "drain-recorded" });
  const baselineCalls = baseline.transport.calls;

  // 4a. Lone receipt without confirmation refuses (no replay of partial results).
  const savedConfirmation = [...confirmation.versions];
  confirmation.versions.length = 0;
  expect((await planReadOnly(options)).result.state).toBe("refused");
  confirmation.versions.push(...savedConfirmation);

  // 4b. Lone confirmation without receipt refuses.
  const savedReceipt = [...record.versions];
  record.versions.length = 0;
  expect((await planReadOnly(options)).result.state).toBe("refused");
  record.versions.push(...savedReceipt);

  // 4c. Tampered receipt evidence_digest refuses.
  const liveReceipt = record.live();
  const originalReceiptBytes = liveReceipt.bytes;
  const tamperedReceipt = {
    ...JSON.parse(originalReceiptBytes),
    evidence_digest: "f".repeat(64),
  };
  liveReceipt.bytes = JSON.stringify(tamperedReceipt);
  expect((await planReadOnly(options)).result.state).toBe("refused");
  liveReceipt.bytes = originalReceiptBytes;

  // 4d. Stage row generation drift after recording invalidates drainIdentity match.
  const workerGrantKey = `${current.run.prefix}${previewServiceInvokerLogicalIds["tasks-worker"]}.json`;
  const workerRow = mock.storage.objects.get(workerGrantKey);
  const originalGeneration = workerRow.generation;
  workerRow.generation = "77777777777777";
  expect((await planReadOnly(options)).result.state).toBe("refused");
  workerRow.generation = originalGeneration;

  // 5. Mid-flight drift on final reads refuses cleanly.
  const totalStops = baseline.stops.length;
  let stopIndex = 0;
  const lateStopFail = await planReadOnly(options, undefined, async () => {
    stopIndex += 1;
    return stopIndex < totalStops;
  });
  expect(lateStopFail.result.state).toBe("refused");

  let hook: ((call: TransportCall) => Response | undefined) | undefined;
  const runWithHook = () => planReadOnly(options, (call) => hook?.(call));

  hook = onLastRead(baselineCalls, versionsOf(confirmationKey), () => {
    confirmation.versions.push({
      generation: "799",
      bytes: "{}",
      softDeleted: true,
    });
  });
  expect((await runWithHook()).result.state).toBe("refused");
  confirmation.versions.length = 0;
  confirmation.versions.push(...savedConfirmation);

  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "api.github.com" &&
      call.path.endsWith(`/pulls/${pr.number}`),
    () => {
      pr.state = "closed";
    }
  );
  expect((await runWithHook()).result.state).toBe("refused");
  pr.state = "open";

  const buildEntry = current.run.candidate.entry;
  const savedBuildGeneration = buildEntry.generation;
  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "storage.googleapis.com" &&
      call.path.includes("preview-builds") &&
      !call.media,
    () => {
      buildEntry.generation = String(Number(savedBuildGeneration) + 1);
    }
  );
  expect((await runWithHook()).result.state).toBe("refused");
  buildEntry.generation = savedBuildGeneration;

  hook = undefined;
  expect((await planReadOnly(options)).result).toEqual({
    state: "drain-recorded",
  });
  expect(capture.uploads).toBe(1);
  expect(capture.confirmations).toBe(1);
  expect(mock.writes).toHaveLength(writesAfterGrants);
  expect(desired.environment_id.length).toBeGreaterThan(0);
}, 120000);
