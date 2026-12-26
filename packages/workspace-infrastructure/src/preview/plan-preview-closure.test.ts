import { expect, test } from "bun:test";
import {
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  onLastRead,
  type TransportCall,
} from "./preview-review-observations.test-utils";

const { previewReviewHost } = await import(
  new URL("./review-preview-job.test-utils.mjs", import.meta.url).href
);
const { planPreviewClosure } = await import(
  new URL("./plan-preview-closure.mjs", import.meta.url).href
);
const { closureReaderInput, observeClosureTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { closedPreviewFixture } = await import(
  new URL("./plan-preview-closure.test-utils.mjs", import.meta.url).href
);
const { approvalRecordKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-record.mjs",
    import.meta.url
  ).href
);
const { buildRecordKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/build-record.mjs",
    import.meta.url
  ).href
);
const { evidenceDigest } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs",
    import.meta.url
  ).href
);
const { previewStackKey, previewStagePrefix, previewStateKey } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/preview-state.mjs",
    import.meta.url
  ).href
);
const { deployQueueGrants } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/published-queues.test-utils.mjs",
    import.meta.url
  ).href
);
const { member, queueName, sha } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/queue.test-utils.mjs",
    import.meta.url
  ).href
);

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-stub|policy_etag|closed_at|observed_at/i;

type ClosurePlanOutcome = {
  state: string;
  next?: string;
  reason?: string;
  pr_number?: number;
  head_sha?: string;
  merged?: boolean;
  database?: string;
};

function assertSafeAdvisory(result: ClosurePlanOutcome) {
  expect(JSON.stringify(result)).not.toMatch(leakPattern);
  const fields =
    result.state === "refused" || result.state === "alert"
      ? ["reason", "state"]
      : [
          "database",
          "head_sha",
          "merged",
          result.state === "wait" ? "reason" : "next",
          "pr_number",
          "state",
        ];
  expect(Object.keys(result).sort()).toEqual(fields.sort());
}

// The full Alchemy initial and installed cases run this same check before
// protected verification and after queue retirement in first-preview-shutdown.
for (const merged of [true, false]) {
  test(`no label or flow selection is needed after ${merged ? "merge" : "close without merge"}`, async () => {
    const box = closedPreviewFixture({ merged });
    const transport = observeClosureTransport(box.options.request);
    const plan = () =>
      planPreviewClosure(
        closureReaderInput(box.options, { request: transport.request })
      );
    box.pull.body = "no flow selection";
    box.pull.labels = [];
    for (const database of ["present", "absent"]) {
      if (database === "absent")
        box.branches.delete(box.approvalRow.neon_branch_id);
      const job = previewReviewHost(
        "closure",
        closureReaderInput(box.options, { request: transport.request })
      );
      expect(
        (await job.command({ WORKSPACE_PREVIEW_BINDING_READER: "unused" }))
          .state
      ).toBe("refused");
      expect(
        (await job.command({ VERCEL_CLIENT_SECRET: "unused" })).state
      ).toBe("refused");
      expect(job.calls.requests).toBe(0);
      expect(job.calls.sessions).toBe(0);
      const advice = await job.command();
      expect(job.calls.pull).toBe(0);
      expect(job.calls.requests).toBeGreaterThan(0);
      expect(job.calls.sessions).toBeGreaterThan(0);
      expect(job.calls.closed).toBe(job.calls.sessions);
      const result = await plan();
      expect(advice).toEqual(result);
      expect(result).toEqual({
        state: "verify-closed-drain",
        next: "verifyClosedPreviewDrain",
        pr_number: box.pull.number,
        head_sha: box.pull.head.sha,
        merged,
        database,
      });
      assertSafeAdvisory(result);
    }
    expect(transport.writes).toBeEmpty();
  });
}

test("preserves queue-draining and build-owned waits and prioritizes database-retired-with-work", async () => {
  const box = closedPreviewFixture({ merged: true, database: "present" });
  const firstQueue = queueName(box.desired, previewQueueTopics[0]);
  const head = box.desired.version.head_sha;
  const transport = observeClosureTransport(box.options.request);
  const planInput = () =>
    closureReaderInput(box.options, { request: transport.request });

  // Pending task with present database -> queue-draining wait (no raw timestamps).
  box.world.tasks.set(firstQueue, {
    tasks: [{ name: `${firstQueue}/tasks/task-1` }],
  });
  const draining = await planPreviewClosure(planInput());
  expect(draining).toEqual({
    state: "wait",
    reason: "queue-draining",
    pr_number: 17,
    head_sha: head,
    merged: true,
    database: "present",
  });
  assertSafeAdvisory(draining);

  // Claimed build with present database -> build-owned wait.
  box.world.tasks.delete(firstQueue);
  box.build.body.owner = {
    run_id: "999",
    run_attempt: "1",
    workflow_sha: sha("c"),
    head_sha: head,
  };
  const buildOwnedPresent = await planPreviewClosure(planInput());
  expect(buildOwnedPresent).toEqual({
    state: "wait",
    reason: "build-owned",
    pr_number: 17,
    head_sha: head,
    merged: true,
    database: "present",
  });
  assertSafeAdvisory(buildOwnedPresent);

  // Claimed build with absent database and empty queues -> build-owned wait.
  const savedBranch = box.branches.get(box.approvalRow.neon_branch_id);
  box.branches.clear();
  const buildOwnedAbsent = await planPreviewClosure(planInput());
  expect(buildOwnedAbsent).toEqual({
    state: "wait",
    reason: "build-owned",
    pr_number: 17,
    head_sha: head,
    merged: true,
    database: "absent",
  });
  assertSafeAdvisory(buildOwnedAbsent);

  // Pending task + absent database -> database-retired-with-work alert wins over build-owned!
  box.world.tasks.set(firstQueue, {
    tasks: [{ name: `${firstQueue}/tasks/task-2` }],
  });
  expect(await planPreviewClosure(planInput())).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  // Alert also wins when drain receipt is missing and build is idle.
  box.build.body.owner = null;
  const savedReceipt = box.drainStore.at(box.receiptKey).live;
  box.drainStore.at(box.receiptKey).live = undefined;
  expect(await planPreviewClosure(planInput())).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });
  box.drainStore.at(box.receiptKey).live = savedReceipt;

  // Alert wins over lease loss / ledger drift occurring during the scan.
  let tripped = false;
  const driftTransport = observeClosureTransport(
    box.options.request,
    (call: TransportCall) => {
      if (!tripped && call.host === "console.neon.tech") {
        tripped = true;
        box.setLeaseHeld(false);
        box.records.get(approvalRecordKey).generation = "445";
      }
      return undefined;
    }
  );
  expect(
    await planPreviewClosure(
      closureReaderInput(box.options, { request: driftTransport.request })
    )
  ).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });
  box.setLeaseHeld(true);
  box.records.get(approvalRecordKey).generation = "444";

  // Alert appearing between first sample and second sample wins over plan-stale.
  box.world.tasks.delete(firstQueue);
  box.branches.set(box.approvalRow.neon_branch_id, savedBranch);
  const baseline = observeClosureTransport(box.options.request);
  expect(
    (
      await planPreviewClosure(
        closureReaderInput(box.options, { request: baseline.request })
      )
    ).state
  ).toBe("verify-closed-drain");

  let secondRoundAlert = false;
  const midAlertTransport = observeClosureTransport(
    box.options.request,
    (call: TransportCall) => {
      if (
        !secondRoundAlert &&
        call.host === "storage.googleapis.com" &&
        call.prefix === box.confirmationKey &&
        call.versions
      ) {
        secondRoundAlert = true;
        box.branches.clear();
        box.world.tasks.set(firstQueue, {
          tasks: [{ name: `${firstQueue}/tasks/late` }],
        });
      }
      return undefined;
    }
  );
  expect(
    await planPreviewClosure(
      closureReaderInput(box.options, { request: midAlertTransport.request })
    )
  ).toEqual({
    state: "alert",
    reason: "database-retired-with-work",
  });

  expect(transport.writes).toBeEmpty();
  expect(driftTransport.writes).toBeEmpty();
  expect(midAlertTransport.writes).toBeEmpty();
});

test("rejects overrides, writer tokens, callbacks, proxies, mode-off, and invalid context before any I/O", async () => {
  const box = closedPreviewFixture({ merged: false, database: "present" });
  let coordinatorCalls = 0;
  const transport = observeClosureTransport(box.options.request);
  const valid = closureReaderInput(box.options, {
    request: transport.request,
    connectCoordinator: async () => {
      coordinatorCalls += 1;
      return box.options.connectCoordinator();
    },
  });

  // Mode off refuses before any I/O.
  for (const mode of ["off", "legacy", "", undefined]) {
    expect(
      await planPreviewClosure({
        ...valid,
        env: { ...valid.env, WORKSPACE_PREVIEW_MODE: mode },
      })
    ).toEqual({ state: "refused", reason: "mode-off" });
  }

  // Invalid / untrusted context refuses before any I/O.
  for (const badEnv of [
    { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_REF: "refs/heads/feat/other" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REPOSITORY: "other/repo" },
    {
      GITHUB_WORKFLOW_REF:
        "Deskohub/deskohub-site/.github/workflows/other.yml@refs/heads/main",
    },
    { GITHUB_WORKFLOW_SHA: sha("f") },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_RUN_ID: "not-a-number" },
    { PR_NUMBER: "0" },
    { PR_NUMBER: Number(valid.env.PR_NUMBER) },
    { HEAD_SHA: [valid.env.HEAD_SHA] },
    { HEAD_SHA: "not-a-sha" },
    { WORKSPACE_PREVIEW_APPROVAL_WRITER: "unexpected" },
    { VERCEL_CLIENT_SECRET: "unexpected" },
  ]) {
    expect(
      await planPreviewClosure({
        ...valid,
        env: { ...valid.env, ...badEnv },
      })
    ).toEqual({ state: "refused", reason: "controller-unverified" });
  }

  // Invalid or colliding reader tokens refuse before any I/O.
  for (const badTokens of [
    { approvalAccessToken: valid.sandboxAccessToken },
    { receiptAccessToken: valid.sandboxAccessToken },
    { receiptAccessToken: valid.approvalAccessToken },
    { approvalAccessToken: valid.credentials.GH_TOKEN },
    { receiptAccessToken: valid.credentials.NEON_API_KEY },
    { approvalAccessToken: "bad token with space" },
    { sandboxAccessToken: "" },
    { receiptAccessToken: "  padded  " },
    {
      credentials: {
        GH_TOKEN: valid.credentials.NEON_API_KEY,
        NEON_API_KEY: valid.credentials.NEON_API_KEY,
      },
    },
  ]) {
    expect(await planPreviewClosure({ ...valid, ...badTokens })).toEqual({
      state: "refused",
      reason: "controller-unconfigured",
    });
  }

  // Overrides, writer tokens, callbacks, proxies, getters, symbols, and extra credentials refuse before I/O.
  const unexpectedFields = [
    "authorizeDrain",
    "authorizeShutdown",
    "verifyPublishersStopped",
    "authorizeQueueRemoval",
    "authorizeApprovalRelease",
    "authorize",
    "approvalWriterToken",
    "approvalRetirementAccessToken",
    "vercelCreateToken",
    "vercelRemovalAccessToken",
    "journalAccessToken",
    "retirementAccessToken",
    "deploymentRequestToken",
    "changeAccessToken",
    "progressAccessToken",
    "bindingJournalToken",
    "recordAccess",
    "recordRetirementAccess",
    "readPr",
    "readLease",
    "checkReview",
    "desired",
    "record",
    "snapshot",
    "output",
    "decision",
    "now",
    "allowLegacy",
  ];
  let getterCalls = 0;
  const getter = {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "unexpected";
    },
  };
  for (const bad of [
    ...unexpectedFields.map((field) => ({ ...valid, [field]: true })),
    { ...valid, [Symbol("extra")]: true },
    Object.defineProperty({ ...valid }, "hidden", { value: "secret" }),
    Object.defineProperty({ ...valid }, "receiptAccessToken", getter),
    {
      ...valid,
      env: Object.defineProperty({ ...valid.env }, "PR_NUMBER", getter),
    },
    {
      ...valid,
      credentials: Object.defineProperty(
        { ...valid.credentials },
        "GH_TOKEN",
        getter
      ),
    },
    {
      ...valid,
      credentials: {
        ...valid.credentials,
        VERCEL_CLIENT_SECRET: "stub-vercel-secret",
      },
    },
    {
      ...valid,
      credentials: {
        ...valid.credentials,
        VERCEL_CLIENT_ID: "stub-id",
        VERCEL_CLIENT_SECRET: "stub-secret",
        VERCEL_INSTALLATION_ID: "stub-inst",
      },
    },
    null,
    undefined,
    "string",
    [],
    new Proxy(valid, {}),
    { ...valid, env: new Proxy(valid.env, {}) },
    { ...valid, credentials: new Proxy(valid.credentials, {}) },
    Object.assign(Object.create({ extra: "inherited" }), valid),
  ]) {
    expect(await planPreviewClosure(bad)).toEqual({
      state: "refused",
      reason: "closure-unverified",
    });
  }

  expect(getterCalls).toBe(0);
  expect(coordinatorCalls).toBe(0);
  expect(transport.calls).toBeEmpty();

  // Synchronous mutation of caller objects after invocation does not affect snapshot.
  const mutableEnv = { ...valid.env };
  const mutableCredentials = { ...valid.credentials };
  const pending = planPreviewClosure({
    ...valid,
    env: mutableEnv,
    credentials: mutableCredentials,
  });
  mutableEnv.WORKSPACE_PREVIEW_MODE = "off";
  mutableEnv.HEAD_SHA = sha("f");
  mutableCredentials.GH_TOKEN = "mutated-token";
  expect(await pending).toEqual({
    state: "verify-closed-drain",
    next: "verifyClosedPreviewDrain",
    pr_number: 17,
    head_sha: box.desired.version.head_sha,
    merged: false,
    database: "present",
  });
  expect(transport.writes).toBeEmpty();
});

test("refuses approval, PR, stage, drain, unreadable-provider faults, and mid-flight drift with zero writes", async () => {
  const box = closedPreviewFixture({ merged: false, database: "present" });
  let hook: ((call: TransportCall) => Response | undefined) | undefined;
  const transport = observeClosureTransport(
    box.options.request,
    (call: TransportCall) => hook?.(call)
  );
  const planInput = (overrides = {}) =>
    closureReaderInput(box.options, {
      request: transport.request,
      ...overrides,
    });

  // Baseline succeeds and captures exact read sequence for last-read drift probes.
  const baselineResult = await planPreviewClosure(planInput());
  expect(baselineResult.state).toBe("verify-closed-drain");
  const baselineCalls = transport.calls.slice();

  const expectRefused = async (reason: string, overrides = {}) => {
    const result = await planPreviewClosure(planInput(overrides));
    expect(result).toEqual({ state: "refused", reason });
    assertSafeAdvisory(result);
    expect(transport.writes).toBeEmpty();
  };

  // Missing / unreadable approval ledger.
  const savedLedger = box.records.get(approvalRecordKey);
  box.records.delete(approvalRecordKey);
  await expectRefused("approval-unverified");
  box.records.set(approvalRecordKey, savedLedger);

  // Unapproved last push: env pins newer commit than ledger.
  await expectRefused("approval-unverified", {
    env: { ...box.env, HEAD_SHA: sha("b") },
  });

  // Unapproved last push: PR on GitHub closed at newer commit than approved row.
  const savedHeadSha = box.pull.head.sha;
  box.pull.head.sha = sha("b");
  await expectRefused("closure-unverified");
  box.pull.head.sha = savedHeadSha;

  // Wrong neonProjectId vs approved row.
  await expectRefused("approval-unverified", { neonProjectId: "other-proj" });

  // Unrelated sibling PR in the same ledger still succeeds, while a shared head_ref refuses.
  const siblingRow = {
    ...box.approvalRow,
    pr_number: "98",
    head_ref: "feat/pr-98",
    vercel_deployment_id: "dpl_stub98",
    neon_branch_id: "br-stub-98",
  };
  box.approvals.approvals.push(siblingRow);
  expect(await planPreviewClosure(planInput())).toEqual(baselineResult);
  box.approvals.approvals.pop();

  box.approvals.approvals.push({
    ...siblingRow,
    head_ref: box.approvalRow.head_ref,
  });
  await expectRefused("approval-unverified");
  box.approvals.approvals.pop();

  // Another open PR reusing the same head branch.
  box.pulls.set("99", {
    ...box.pull,
    number: 99,
    state: "open",
    closed_at: null,
    merged: false,
    merged_at: null,
  });
  await expectRefused("closure-unverified");
  box.pulls.delete("99");

  // Reopened PR.
  box.pull.state = "open";
  await expectRefused("closure-unverified");
  box.pull.state = "closed";

  // Lost branch lease & completed/inactive run.
  box.setLeaseHeld(false);
  await expectRefused("controller-unverified");
  box.setLeaseHeld(true);

  box.run.status = "completed";
  await expectRefused("controller-unverified");
  box.run.status = "in_progress";

  // Missing build record.
  const buildKey = buildRecordKey(box.desired.environment_id);
  const savedBuild = box.records.get(buildKey);
  box.records.delete(buildKey);
  await expectRefused("build-unverified");
  box.records.set(buildKey, savedBuild);

  // Unreadable Neon branch never claims absent!
  hook = (call) =>
    call.host === "console.neon.tech"
      ? new Response(null, { status: 503 })
      : undefined;
  await expectRefused("database-unverified");
  hook = undefined;

  // Remaining enqueue grants on a closed PR refuse cleanly.
  const [firstTopic] = previewQueueTopics;
  if (!firstTopic) throw new Error("expected preview queue topic");
  const firstQueue = queueName(box.desired, firstTopic);
  const savedPolicy = box.world.queuePolicies.get(firstQueue);
  box.world.queuePolicies.set(firstQueue, {
    version: 1,
    etag: "BwU=",
    bindings: [
      {
        role: "roles/cloudtasks.enqueuer",
        members: previewQueueEnqueuers[firstTopic].map((role: string) =>
          member(box.desired, role)
        ),
      },
    ],
  });
  const deployedGrants = deployQueueGrants(box.world, box.desired, [
    firstTopic,
  ]);
  await expectRefused("enqueue-grants-remain");
  box.world.queuePolicies.set(firstQueue, savedPolicy);

  // Leftover grant row while queue IAM policy is empty -> ambiguous/interrupted grant state.
  await expectRefused("grant-state-unverified");
  for (const key of Object.values(deployedGrants[firstTopic])) {
    box.world.objects.delete(key);
  }

  // Interrupted environment stage: active __lease__.json.
  const envLeaseKey = `${previewStagePrefix(box.desired.environment_id)}__lease__.json`;
  box.world.putObject(envLeaseKey, {
    token: "active-deploy",
    expiresAt: Date.now() + 60_000,
  });
  await expectRefused("queues-unverified");
  box.world.objects.delete(envLeaseKey);

  // Interrupted record stage: active record stack __lease__.json.
  const recordLeaseKey = previewStackKey(
    previewRecordStack,
    box.desired.environment_id,
    "__lease__"
  );
  box.world.putObject(recordLeaseKey, {
    token: "active-record-deploy",
    expiresAt: Date.now() + 60_000,
  });
  await expectRefused("stage-interrupted");
  box.world.objects.delete(recordLeaseKey);

  // Interrupted queue row (status: "deleting").
  const queueRowKey = previewStateKey(
    box.desired.environment_id,
    previewQueueLogicalIds[firstTopic]
  );
  const savedQueueRow = box.world.objects.get(queueRowKey);
  box.world.putObject(queueRowKey, {
    ...savedQueueRow.body,
    status: "deleting",
  });
  await expectRefused("queues-unverified");
  box.world.objects.set(queueRowKey, savedQueueRow);

  // Partly retired stage: one queue absent (row & Cloud Tasks queue removed).
  const savedQueue = box.world.queues.get(firstQueue);
  box.world.objects.delete(queueRowKey);
  box.world.queues.delete(firstQueue);
  await expectRefused("stage-partly-retired");
  box.world.objects.set(queueRowKey, savedQueueRow);
  box.world.queues.set(firstQueue, savedQueue);

  // Drain record faults: missing, lone receipt, orphan confirmation, noncurrent/soft-deleted.
  const receiptEntry = box.drainStore.at(box.receiptKey);
  const confEntry = box.drainStore.at(box.confirmationKey);
  const savedReceipt = receiptEntry.live;
  const savedConf = confEntry.live;

  receiptEntry.live = undefined;
  confEntry.live = undefined;
  await expectRefused("drain-unverified");

  receiptEntry.live = savedReceipt;
  await expectRefused("drain-unverified");

  receiptEntry.live = undefined;
  confEntry.live = savedConf;
  await expectRefused("drain-unverified");
  receiptEntry.live = savedReceipt;

  receiptEntry.noncurrent.push({ generation: "700" });
  await expectRefused("drain-unverified");
  receiptEntry.noncurrent.length = 0;

  confEntry.softDeleted.push("703");
  await expectRefused("drain-unverified");
  confEntry.softDeleted.length = 0;

  // Same-second confirmation (exact second & sub-second), post-closure, future-dated.
  for (const badTime of [
    "2026-12-01T10:00:00.000Z",
    "2026-12-01T10:00:00.500Z",
    "2026-12-01T10:00:05.000Z",
    new Date(Date.now() + 60_000).toISOString(),
  ]) {
    box.setDrain({ confirmationTime: badTime });
    await expectRefused("drain-unverified");
  }

  // Foreign drain records: wrong workflow_id, stale build_generation, stale approval_digest, wrong head_sha.
  for (const receiptOverrides of [
    { workflow_id: "99999" },
    { build_generation: "999" },
    {
      approval_digest: evidenceDigest({
        ...box.approvalRow,
        head_sha: sha("d"),
      }),
    },
    { head_sha: sha("d") },
  ]) {
    box.setDrain({ receiptOverrides });
    await expectRefused("drain-unverified");
  }
  box.setDrain();

  // Unreadable drain storage.
  hook = (call) =>
    call.host === "storage.googleapis.com" &&
    (call.prefix === box.receiptKey || call.prefix === box.confirmationKey)
      ? new Response(null, { status: 500 })
      : undefined;
  await expectRefused("drain-unverified");
  hook = undefined;

  // Transport or coordinator throwing an error never leaks or throws and performs zero writes.
  hook = (call) => {
    if (call.host === "api.github.com") {
      throw new Error("synthetic-secret-in-transport-error");
    }
    return undefined;
  };
  await expectRefused("controller-unverified");
  hook = undefined;

  await expectRefused("controller-unverified", {
    connectCoordinator: async () => {
      throw new Error("synthetic-secret-in-coordinator-error");
    },
  });

  // Unreadable record-stack lease listing refuses cleanly.
  hook = (call) =>
    call.host === "storage.googleapis.com" &&
    call.prefix?.startsWith(`${previewRecordStack}/`)
      ? new Response(null, { status: 500 })
      : undefined;
  await expectRefused("stage-interrupted");
  hook = undefined;

  // Mid-flight drift on final reads: ledger generation bump, PR reopen, lease loss, drain soft-delete.
  const ledgerMeta = (call: TransportCall) =>
    call.host === "storage.googleapis.com" &&
    call.path.includes("preview-approvals") &&
    !call.media;
  hook = onLastRead(baselineCalls, ledgerMeta, () => {
    box.records.get(approvalRecordKey).generation = "445";
  });
  await expectRefused("plan-stale");
  box.records.get(approvalRecordKey).generation = "444";

  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "storage.googleapis.com" &&
      call.prefix === box.confirmationKey &&
      call.versions,
    () => {
      confEntry.softDeleted.push("799");
    }
  );
  await expectRefused("plan-stale");
  confEntry.softDeleted.length = 0;

  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "api.github.com" &&
      call.path.endsWith(`/pulls/${box.pull.number}`),
    () => {
      box.pull.state = "open";
    }
  );
  await expectRefused("plan-stale");
  box.pull.state = "closed";

  hook = onLastRead(baselineCalls, ledgerMeta, () => {
    box.setLeaseHeld(false);
  });
  await expectRefused("plan-stale");
  box.setLeaseHeld(true);

  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "storage.googleapis.com" &&
      call.path.includes("preview-builds") &&
      !call.media,
    () => {
      box.build.generation = "124";
    }
  );
  await expectRefused("plan-stale");
  box.build.generation = "123";

  hook = onLastRead(
    baselineCalls,
    (call) =>
      call.host === "api.github.com" && call.path.includes("/actions/runs/"),
    () => {
      box.run.status = "completed";
    }
  );
  await expectRefused("plan-stale");
  box.run.status = "in_progress";
  hook = undefined;

  // Restored clean state succeeds again with zero writes throughout.
  expect(await planPreviewClosure(planInput())).toEqual(baselineResult);
  expect(transport.writes).toBeEmpty();
});
