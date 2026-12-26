import { expect, test } from "bun:test";
import {
  onLastRead,
  type TransportCall,
  versionsOf,
} from "./preview-review-observations.test-utils";

const { status } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs",
    import.meta.url
  ).href
);
const { publishPreviewE2EStatus } = await import(
  new URL("./plan-preview-e2e.mjs", import.meta.url).href
);
const { isPreviewMetadataRead, observeTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { afterStatusController, changeOtherApproval, publishFixture } =
  await import(
    new URL("./publish-preview-e2e-status.test-utils.mjs", import.meta.url).href
  );
const { reviewInstalledStatus } = await import(
  new URL("./review-installed-status.mjs", import.meta.url).href
);
const { installedStatusFixture, statusReviewHarness } = await import(
  new URL("./review-installed-status.test-utils.mjs", import.meta.url).href
);
const { expectCleanResult, expectRefusedResult, expectZeroValidationIo } =
  await import(
    new URL("./review-installed-validation.test-utils.mjs", import.meta.url)
      .href
  );
const { connectionsFor } = await import(
  new URL("./verify-preview-migration.test-utils.mjs", import.meta.url).href
);

const timeout = 240_000;
const writerRoles = new Set([
  "state",
  "container",
  "grant",
  "version",
  "journal",
]);

type RecordCall = { role: string; method: string; host: string; path: string };

const assertViewerOnlyRecordReads = (
  record: { calls: RecordCall[]; rejected: RecordCall[] },
  startIndex: number
) => {
  const later = record.calls.slice(startIndex);
  expect(later.some((call) => call.role === "viewer")).toBe(true);
  expect(later.every(isPreviewMetadataRead)).toBe(true);
  expect(later.some((call) => writerRoles.has(call.role))).toBe(false);
  expect(record.rejected).toBeEmpty();
};

test(
  "reviews installed passed verdict before publication, confirms same-controller receipt, and requires review on a new controller without writes",
  async () => {
    const { world, fixture } = await installedStatusFixture("success");
    const record = world.publication.provisioned.record;
    const recordStart = record.calls.length;
    const sandboxWritesBefore = world.sandbox.writes.length;
    const harness = statusReviewHarness(fixture);

    // Before any status write, candidate requires separate approved publication.
    const reviewInput = harness.input();
    const pending = reviewInstalledStatus(reviewInput);
    // Synchronous mutation after invocation cannot alter the snapshotted readers.
    reviewInput.env.PR_NUMBER = "99";
    reviewInput.env.WORKSPACE_PREVIEW_MODE = "off";
    reviewInput.credentials.GH_TOKEN = "mutated-after-call";
    reviewInput.bindingJournalToken = "mutated-binding";
    reviewInput.statusJournalToken = "mutated-status-journal";
    reviewInput.migration.plan.after_digest = "f".repeat(64);
    reviewInput.sendFrontend = () => {
      throw new Error("frontend probe replaced after start");
    };
    reviewInput.migration.readSchema = () => {
      throw new Error("schema reader replaced after start");
    };

    const candidate = await pending;
    expect(candidate).toEqual({
      state: "review-status",
      kind: "passed",
      flows: "admin",
    });
    expectCleanResult(candidate, ["flows", "kind", "state"]);
    expect(harness.calls.probes).toBe(1);
    expect(harness.calls.schemaReads).toBeGreaterThan(0);
    expect(harness.transport.writes).toBeEmpty();
    expect(fixture.status.posts).toBeEmpty();
    expect(fixture.status.intents()).toBeEmpty();
    expect(fixture.status.receipts()).toBeEmpty();
    expect(fixture.status.decisions).toBeEmpty();
    expect(world.sandbox.writes).toHaveLength(sandboxWritesBefore);
    assertViewerOnlyRecordReads(record, recordStart);

    // Publish via the separate approved writer, then confirm read-only.
    expect(await publishPreviewE2EStatus(fixture.writer)).toEqual({
      state: "published",
      kind: "passed",
      flows: "admin",
    });
    expect(fixture.status.posts).toHaveLength(1);
    expect(fixture.status.intents()).toHaveLength(1);
    expect(fixture.status.receipts()).toHaveLength(1);

    const confirmedRecordStart = record.calls.length;
    harness.resetCalls();
    const confirmed = await reviewInstalledStatus(harness.input());
    expect(confirmed).toEqual({
      state: "status-confirmed",
      kind: "passed",
      flows: "admin",
    });
    expectCleanResult(confirmed, ["flows", "kind", "state"]);
    expect(harness.transport.writes).toBeEmpty();
    expect(fixture.status.posts).toHaveLength(1);
    expect(fixture.status.intents()).toHaveLength(1);
    expect(fixture.status.receipts()).toHaveLength(1);
    assertViewerOnlyRecordReads(record, confirmedRecordStart);

    // A sibling approval preserves status confirmation without a new write.
    await changeOtherApproval(fixture);
    const afterSibling = await reviewInstalledStatus(harness.input());
    expect(afterSibling).toEqual({
      state: "status-confirmed",
      kind: "passed",
      flows: "admin",
    });
    expect(harness.transport.writes).toBeEmpty();

    // A new controller run cannot treat an earlier controller's status as confirmed.
    const next = afterStatusController(fixture);
    next.status.state.statuses = [...fixture.status.state.statuses];
    next.status.state.nextId = fixture.status.state.nextId;
    const nextHarness = statusReviewHarness(next);
    const nextCandidate = await reviewInstalledStatus(nextHarness.input());
    expect(nextCandidate).toEqual({
      state: "review-status",
      kind: "passed",
      flows: "admin",
    });
    expectCleanResult(nextCandidate, ["flows", "kind", "state"]);
    expect(nextHarness.transport.writes).toBeEmpty();
    expect(next.status.posts).toBeEmpty();

    expect(await publishPreviewE2EStatus(next.writer)).toEqual({
      state: "published",
      kind: "passed",
      flows: "admin",
    });
    const nextConfirmed = await reviewInstalledStatus(nextHarness.input());
    expect(nextConfirmed).toEqual({
      state: "status-confirmed",
      kind: "passed",
      flows: "admin",
    });
    expect(nextHarness.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "reviews failed verdict confined to failed subset, and keeps label-only skipped-none separate without hiding failures",
  async () => {
    // Failed subset under wider PR selection.
    const failed = await installedStatusFixture("failure");
    failed.fixture.pr.body = "## E2E flows\n- all\n";
    const failHarness = statusReviewHarness(failed.fixture);

    const failCandidate = await reviewInstalledStatus(failHarness.input());
    expect(failCandidate).toEqual({
      state: "review-status",
      kind: "failed",
      flows: "admin",
    });
    expectCleanResult(failCandidate, ["flows", "kind", "state"]);
    expect(failHarness.transport.writes).toBeEmpty();
    expect(failed.fixture.status.posts).toBeEmpty();

    expect(await publishPreviewE2EStatus(failed.fixture.writer)).toEqual({
      state: "published",
      kind: "failed",
      flows: "admin",
    });
    const failConfirmed = await reviewInstalledStatus(failHarness.input());
    expect(failConfirmed).toEqual({
      state: "status-confirmed",
      kind: "failed",
      flows: "admin",
    });
    expectCleanResult(failConfirmed, ["flows", "kind", "state"]);
    expect(failHarness.transport.writes).toBeEmpty();

    // Narrowing a selection can leave the same failure visible. Its receipt
    // still belongs to the old selection, even under the same controller.
    failed.fixture.pr.body = "## E2E flows\n- admin\n- payments\n";
    expectRefusedResult(
      await reviewInstalledStatus(failHarness.input()),
      "status-unverified"
    );
    expect(failHarness.transport.writes).toBeEmpty();
    expect(failed.fixture.status.posts).toHaveLength(1);

    // Even if the PR switches to label-only none, an existing failed E2E run blocks skipped-none.
    failed.fixture.pr.body = "## E2E flows\n- none\n";
    failed.fixture.pr.labels = [{ name: "workspace-preview" }];
    expectRefusedResult(
      await reviewInstalledStatus(failHarness.input()),
      "status-unverified"
    );

    // Label-only preview with flows=none vs no-demand skip and outstanding failure protection.
    const labelOnly = await installedStatusFixture("label", { flows: "none" });
    const labelHarness = statusReviewHarness(labelOnly.fixture);

    const waiting = status(51, "2026-12-01T10:00:00Z", {
      state: "pending",
      description: "Waiting for Vercel preview to resolve E2E",
    });
    const labelPlaceholder = status(50, "2026-12-01T09:00:00Z", {
      state: "failure",
      description:
        "workspace-preview label requests a preview; deploy its Workspace preview or remove the label",
    });
    const priorFailure = status(48, "2026-12-01T07:00:00Z", {
      state: "failure",
      description: "Protected preview E2E failed [flows: admin]",
    });

    // Outstanding failure under either placeholder must refuse skipped-none.
    for (const placeholder of [labelPlaceholder, waiting]) {
      labelOnly.fixture.status.state.statuses = [placeholder, priorFailure];
      expectRefusedResult(
        await reviewInstalledStatus(labelHarness.input()),
        "status-unverified"
      );
      labelOnly.fixture.status.state.statuses = [placeholder];
      const skipCandidate = await reviewInstalledStatus(labelHarness.input());
      expect(skipCandidate).toEqual({
        state: "review-status",
        kind: "skipped-none",
        flows: "none",
      });
      expectCleanResult(skipCandidate, ["flows", "kind", "state"]);
    }

    expect(labelHarness.transport.writes).toBeEmpty();
    expect(labelOnly.fixture.status.posts).toBeEmpty();

    // Publish skipped-none, then confirm read-only.
    expect(await publishPreviewE2EStatus(labelOnly.fixture.writer)).toEqual({
      state: "published",
      kind: "skipped-none",
      flows: "none",
    });
    const skipConfirmed = await reviewInstalledStatus(labelHarness.input());
    expect(skipConfirmed).toEqual({
      state: "status-confirmed",
      kind: "skipped-none",
      flows: "none",
    });
    expectCleanResult(skipConfirmed, ["flows", "kind", "state"]);
    expect(labelHarness.transport.writes).toBeEmpty();

    // Removing the label produces skipped no-demand without probing or status reads.
    labelOnly.fixture.pr.labels = [];
    labelHarness.resetCalls();
    const noDemand = await reviewInstalledStatus(labelHarness.input());
    expect(noDemand).toEqual({ state: "skipped", reason: "no-demand" });
    expectCleanResult(noDemand, ["reason", "state"]);
    expect(labelHarness.calls.probes).toBe(0);
    expect(labelHarness.calls.schemaReads).toBe(0);
    expect(labelHarness.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "preserves missing, wait, and shared-head without implying an outcome or trusting prior statuses as coverage",
  async () => {
    // Unmigrated installed preview refuses.
    const unmigrated = await installedStatusFixture("unmigrated");
    const unmigratedHarness = statusReviewHarness(unmigrated.fixture);
    expectRefusedResult(
      await reviewInstalledStatus(unmigratedHarness.input()),
      "status-unverified"
    );
    expect(unmigratedHarness.transport.writes).toBeEmpty();

    // Migrated preview with no runs returns missing even if a prior passed commit status exists.
    const uncovered = await installedStatusFixture("missing");
    uncovered.fixture.status.state.statuses = [
      status(77, "2026-12-01T10:00:00Z", {
        state: "success",
        description: "Protected preview E2E passed [flows: admin]",
      }),
    ];
    const uncoveredHarness = statusReviewHarness(uncovered.fixture);
    const missing = await reviewInstalledStatus(uncoveredHarness.input());
    expect(missing).toEqual({ state: "missing", flows: "admin" });
    expectCleanResult(missing, ["flows", "state"]);
    expect(uncoveredHarness.transport.writes).toBeEmpty();
    expect(uncovered.fixture.status.posts).toBeEmpty();

    // Partial coverage asks only for missing flows; an active run returns wait; shared head blocks.
    const partial = await installedStatusFixture("success");
    const partialHarness = statusReviewHarness(partial.fixture);
    partial.fixture.pr.body = "## E2E flows\n- admin\n- payments\n";
    const missingPayments = await reviewInstalledStatus(partialHarness.input());
    expect(missingPayments).toEqual({ state: "missing", flows: "payments" });
    expectCleanResult(missingPayments, ["flows", "state"]);

    // Tampered earlier run evidence refuses even when more flows are missing.
    const storedStart = partial.fixture.started().stored;
    const savedLive = storedStart.live;
    storedStart.live = undefined;
    expectRefusedResult(
      await reviewInstalledStatus(partialHarness.input()),
      "status-unverified"
    );
    storedStart.live = savedLive;

    // Active run pauses with wait.
    partial.fixture.history.make({ state: "running", flows: "payments" });
    const waiting = await reviewInstalledStatus(partialHarness.input());
    expect(waiting).toEqual({ state: "wait" });
    expectCleanResult(waiting, ["state"]);

    // Shared head blocks before coverage/status verdict.
    partial.fixture.owners.push({
      ...structuredClone(partial.fixture.pr),
      number: 419,
    });
    const blocked = await reviewInstalledStatus(partialHarness.input());
    expect(blocked).toEqual({ state: "blocked", reason: "shared-head" });
    expectCleanResult(blocked, ["reason", "state"]);
    expect(partialHarness.transport.writes).toBeEmpty();
  },
  timeout
);

test.each(["status-confirmed", "review-status", "unchanged"] as const)(
  "rechecks GitHub history before reporting %s after the final receipt read",
  async (expected) => {
    const reviewing = expected !== "unchanged";
    const { fixture } = await installedStatusFixture("label", {
      flows: "none",
    });
    const { writer, status: recorded } = fixture;
    const outcome = { kind: "skipped-none", flows: "none" };
    expect(await publishPreviewE2EStatus(writer)).toEqual({
      state: "published",
      ...outcome,
    });
    const waiting = (id: number, at: string) =>
      status(id, at, {
        state: "pending",
        description: "Waiting for Vercel preview to resolve E2E",
      });
    if (expected === "review-status") {
      recorded.state.statuses.unshift(waiting(901, "2026-12-01T10:05:00Z"));
    }
    const receipt = recorded.receipts()[0].url.searchParams.get("name");
    const listing = versionsOf(receipt.slice(0, receipt.lastIndexOf("/") + 1));
    const observe = (onCall?: (call: TransportCall) => undefined) => {
      if (reviewing) {
        const { input, transport } = statusReviewHarness(fixture, { onCall });
        return { transport, read: () => reviewInstalledStatus(input()) };
      }
      const transport = observeTransport(writer.request, onCall);
      return {
        transport,
        read: () =>
          publishPreviewE2EStatus({ ...writer, request: transport.request }),
      };
    };
    const baseline = observe();
    expect(await baseline.read()).toEqual({
      state: expected,
      ...outcome,
    });
    let updated = false;
    const late = observe(
      onLastRead(baseline.transport.calls, listing, () => {
        updated = true;
        recorded.state.statuses.unshift(waiting(902, "2026-12-01T10:06:00Z"));
      })
    );
    const result = await late.read();
    expect(updated).toBe(true);
    expect(result).toEqual({
      state: reviewing ? "refused" : "unknown",
      reason: "status-unverified",
    });
    expect(late.transport.writes).toBeEmpty();
    expect(recorded.posts).toHaveLength(1);
    expect(recorded.intents()).toHaveLength(1);
    expect(recorded.receipts()).toHaveLength(1);
  },
  timeout
);

test(
  "refuses incomplete intents, unreadable or damaged status history, unreceipted matches, and mid-review changes",
  async () => {
    const { fixture } = await installedStatusFixture("label", {
      flows: "none",
    });
    const harness = statusReviewHarness(fixture);

    // Matching GitHub status for the current controller WITHOUT a receipt refuses.
    fixture.status.state.statuses = [
      status(805, "2026-12-01T10:01:00Z", {
        state: "success",
        description: "Protected preview E2E skipped [flows: none]",
        target_url: `https://github.com/Deskohub/deskohub-site/actions/runs/${fixture.writer.env.GITHUB_RUN_ID}`,
      }),
    ];
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );

    // Unreadable GitHub status history refuses.
    fixture.status.state.statuses = [];
    fixture.status.hooks.read = () => new Response(null, { status: 503 });
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.status.hooks.read = undefined;

    // Publish cleanly, then verify receipt and history integrity.
    const before = status(78, "2026-12-01T10:04:00Z", {
      state: "pending",
      description: "Waiting for Vercel preview to resolve E2E",
    });
    fixture.status.state.statuses = [before];
    expect(await publishPreviewE2EStatus(fixture.writer)).toEqual({
      state: "published",
      kind: "skipped-none",
      flows: "none",
    });
    const [created] = fixture.status.state.statuses;
    expect(await reviewInstalledStatus(harness.input())).toEqual({
      state: "status-confirmed",
      kind: "skipped-none",
      flows: "none",
    });

    // Unreadable status journal listing refuses even for a confirmed status.
    const receiptKey = fixture.status
      .receipts()[0]
      .url.searchParams.get("name");
    const receiptPrefix = receiptKey.slice(0, receiptKey.lastIndexOf("/") + 1);
    fixture.status.hooks.intentRead = (url: URL) => {
      if (url.searchParams.get("prefix") === receiptPrefix) {
        return new Response(null, { status: 403 });
      }
    };
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.status.hooks.intentRead = undefined;

    // Missing or noncurrent receipt refuses.
    const receiptRow = fixture.journalStore.at(receiptKey);
    const liveReceipt = receiptRow.live;
    receiptRow.live = undefined;
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    receiptRow.live = liveReceipt;
    receiptRow.noncurrent.push({ ...liveReceipt, generation: "9999" });
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    receiptRow.noncurrent.pop();

    // Newer GitHub status on top of an intact settled history returns review-status;
    // any damaged history refuses.
    const newerWaiting = {
      ...before,
      id: 901,
      created_at: "2026-12-01T10:05:00Z",
    };
    fixture.status.state.statuses = [newerWaiting, created, before];
    expect(await reviewInstalledStatus(harness.input())).toEqual({
      state: "review-status",
      kind: "skipped-none",
      flows: "none",
    });
    for (const damaged of [
      [newerWaiting],
      [newerWaiting, { ...created, description: "another result" }, before],
      [
        newerWaiting,
        { ...created, created_at: "2026-12-01T10:04:59Z" },
        before,
      ],
      [newerWaiting, created],
      [newerWaiting, created, { ...before, id: 68 }],
    ]) {
      fixture.status.state.statuses = damaged;
      expectRefusedResult(
        await reviewInstalledStatus(harness.input()),
        "status-unverified"
      );
    }
    fixture.status.state.statuses = [newerWaiting, created, before];

    // A GitHub status change between the first and second status reads refuses.
    let statusReads = 0;
    fixture.status.hooks.read = () => {
      if (++statusReads === 2) {
        fixture.status.state.statuses = [
          { ...newerWaiting, id: 902, created_at: "2026-12-01T10:06:00Z" },
          newerWaiting,
          created,
          before,
        ];
      }
    };
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.status.hooks.read = undefined;
    fixture.status.state.statuses = [newerWaiting, created, before];

    // A concurrent status intent appearing mid-review refuses.
    const intentKey = fixture.status.intents()[0].url.searchParams.get("name");
    const intentPrefix = intentKey.slice(0, intentKey.lastIndexOf("/") + 1);
    let intentListReads = 0;
    const concurrentKey = intentKey.replace(
      /[a-f0-9]{64}\.json$/,
      `${"4".repeat(64)}.json`
    );
    const concurrentEntry = {
      ...fixture.status.intent(),
      before_digest: "4".repeat(64),
    };
    fixture.status.hooks.intentRead = (url: URL) => {
      if (
        url.searchParams.get("prefix") === intentPrefix &&
        ++intentListReads === 3
      ) {
        fixture.journalStore.write(
          concurrentKey,
          new TextEncoder().encode(JSON.stringify(concurrentEntry))
        );
      }
    };
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.status.hooks.intentRead = undefined;
    expect(intentListReads).toBeGreaterThanOrEqual(3);

    // An incomplete earlier intent (lost reply / no receipt) refuses.
    const incomplete = await installedStatusFixture("label", {
      flows: "none",
    });
    incomplete.fixture.status.hooks.post = () => {
      throw new Error("accepted with lost reply");
    };
    expect(await publishPreviewE2EStatus(incomplete.fixture.writer)).toEqual({
      state: "unknown",
      reason: "status-unverified",
    });
    incomplete.fixture.status.hooks.post = undefined;
    expect(incomplete.fixture.status.intents()).toHaveLength(1);
    expect(incomplete.fixture.status.receipts()).toBeEmpty();

    const incompleteHarness = statusReviewHarness(incomplete.fixture);
    expectRefusedResult(
      await reviewInstalledStatus(incompleteHarness.input()),
      "status-unverified"
    );
    expect(incompleteHarness.transport.writes).toBeEmpty();
    expect(incomplete.fixture.status.intents()).toHaveLength(1);
    expect(incomplete.fixture.status.receipts()).toBeEmpty();
  },
  timeout
);

test(
  "refuses missing installed record, stale request, interrupted approval, and lost controller lease",
  async () => {
    // Standalone (non-installed) preview refuses even when given a bindingJournalToken.
    const standalone = await publishFixture("success");
    const standaloneHarness = statusReviewHarness(standalone, {
      bindingJournalToken: "synthetic-standalone-binding-reader",
    });
    expectRefusedResult(
      await reviewInstalledStatus(standaloneHarness.input()),
      "status-unverified"
    );
    expect(standaloneHarness.transport.writes).toBeEmpty();

    // Installed preview refuses stale head, interrupted approval, cancelled controller, lost lease.
    const { fixture } = await installedStatusFixture("success");
    const harness = statusReviewHarness(fixture);

    // Stale HEAD_SHA refuses.
    expectRefusedResult(
      await reviewInstalledStatus(
        harness.input({
          env: {
            ...fixture.writer.env,
            HEAD_SHA: "e".repeat(40),
          },
        })
      ),
      "status-unverified"
    );

    // Lost branch lease refuses.
    const savedLeaseRunId = fixture.sample.run.lease.run_id;
    fixture.sample.run.lease.run_id = "999999";
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.sample.run.lease.run_id = savedLeaseRunId;

    // Inactive controller run refuses.
    const savedStatus = fixture.activeController.status;
    fixture.activeController.status = "completed";
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.activeController.status = savedStatus;

    // Cancelled dispatching controller refuses.
    const savedConclusion = fixture.controller.conclusion;
    fixture.controller.conclusion = "cancelled";
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    fixture.controller.conclusion = savedConclusion;

    // Interrupted approval history refuses.
    await changeOtherApproval(fixture, "removed");
    expectRefusedResult(
      await reviewInstalledStatus(harness.input()),
      "status-unverified"
    );
    expect(harness.transport.writes).toBeEmpty();
  },
  timeout
);

test(
  "rejects malformed shapes, writer fields, database URLs, overrides, proxies, and token collisions before any I/O",
  async () => {
    const { world, migrated, fixture } =
      await installedStatusFixture("unmigrated");
    const writesBefore = world.sandbox.writes.length;
    const harness = statusReviewHarness(fixture);
    const valid = harness.input();
    const { direct, pooled } = connectionsFor(1);

    const reject = async (
      input: object | null,
      reason = "status-unverified"
    ) => {
      harness.resetCalls();
      expectRefusedResult(await reviewInstalledStatus(input), reason);
      expectZeroValidationIo(harness.calls);
      expect(harness.transport.writes).toBeEmpty();
    };

    await reject(null);
    await reject(new Proxy(valid, {}));
    for (const extra of [
      { review: "coverage" },
      { statusToken: fixture.writer.statusToken },
      { authorizeStatus: () => true },
      { dispatchToken: "synthetic-dispatch-writer" },
      { authorizeDispatch: () => true },
      { direct },
      { pooled },
      { result: { state: "review-status", kind: "passed", flows: "admin" } },
      { migration: migrated.options.migration },
      {
        migration: {
          ...valid.migration,
          readSchema: new Proxy(valid.migration.readSchema, {}),
        },
      },
      { sendFrontend: new Proxy(valid.sendFrontend, {}) },
      { e2eWorkflowId: "not-an-id" },
    ]) {
      await reject({ ...valid, ...extra });
    }
    for (const field of [
      "migration",
      "statusJournalToken",
      "bindingJournalToken",
    ]) {
      const missing = { ...valid };
      delete missing[field];
      await reject(missing);
    }
    let accessed = false;
    await reject(
      Object.defineProperty({ ...valid }, "statusJournalToken", {
        enumerable: true,
        get() {
          accessed = true;
          return valid.statusJournalToken;
        },
      })
    );
    expect(accessed).toBe(false);

    for (const statusJournalToken of [
      valid.dispatchJournalToken,
      valid.migration.accessToken,
      valid.bindingJournalToken,
      valid.credentials.VERCEL_CLIENT_SECRET,
      "invalid token",
    ]) {
      await reject({ ...valid, statusJournalToken }, "controller-unconfigured");
    }
    await reject(
      { ...valid, e2eWorkflowId: valid.workflowId },
      "controller-unconfigured"
    );
    await reject(
      { ...valid, env: { ...valid.env, WORKSPACE_PREVIEW_MODE: "off" } },
      "mode-off"
    );
    for (const env of [
      { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_WORKFLOW_SHA: valid.env.HEAD_SHA },
    ]) {
      await reject(
        { ...valid, env: { ...valid.env, ...env } },
        "request-unverified"
      );
    }

    expect(world.sandbox.writes).toHaveLength(writesBefore);
    expect(fixture.status.posts).toBeEmpty();
    expect(fixture.status.intents()).toBeEmpty();
    expect(fixture.status.receipts()).toBeEmpty();
  },
  timeout
);
