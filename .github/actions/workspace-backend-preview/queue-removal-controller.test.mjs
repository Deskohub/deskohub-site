import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { sha } from "./drain-receipt.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { deployQueueGrants } from "./published-queues.test-utils.mjs";
import { inspectQueueRemoval } from "./queue-removal-controller.mjs";
import { standaloneQueueRemovalFixture } from "./queue-removal-controller.test-utils.mjs";
import { member } from "./queue.test-utils.mjs";

const expectedUnknown = Object.freeze({
  state: "unknown",
  reason: "queue-removal-unverified",
});

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|policy_etag|closed_at|observed_at|marker_generation|marker_digest|secret-in-error|wp-[0-9a-f]{6}-/i;

function assertSafeAdvisory(result) {
  assert.doesNotMatch(JSON.stringify(result), leakPattern);
  const expectedKeys =
    result.state === "unknown" || result.state === "alert"
      ? ["reason", "state"]
      : result.state === "wait"
        ? ["database", "merged", "reason", "state"]
        : result.state === "review-delivery"
          ? ["database", "merged", "state"]
          : ["database", "merged", "state", "topic"];
  assert.deepEqual(Object.keys(result).sort(), expectedKeys);
}

describe("inspectQueueRemoval: normal progression and delivery handoff", () => {
  for (const [merged, database] of [
    [true, "absent"],
    [false, "present"],
  ]) {
    test(`advises each next queue in canonical order then review-delivery (merged=${merged}, database=${database})`, async () => {
      const { primary, sibling, queues } = await standaloneQueueRemovalFixture({ merged, database });

      const siblingBefore = await inspectQueueRemoval(sibling.inspectionInput());
      assert.deepEqual(siblingBefore, {
        state: "remove-next-queue",
        topic: previewQueueTopics[0],
        merged: false,
        database: "present",
      });
      assertSafeAdvisory(siblingBefore);
      assert.deepEqual(sibling.writes, []);

      primary.clearHistory();
      for (const topic of previewQueueTopics) {
        const advised = await inspectQueueRemoval(primary.inspectionInput());
        assert.deepEqual(advised, {
          state: "remove-next-queue",
          topic,
          merged,
          database,
        });
        assertSafeAdvisory(advised);
        assert.deepEqual(primary.writes, []);
        assert.ok(primary.stopCalls.length >= 2);
        assert.deepEqual(primary.stopCalls[0], {
          environment_id: primary.desired.environment_id,
          head_sha: primary.desired.version.head_sha,
          deployment_id: primary.approval.vercel_deployment_id,
        });
        assert.deepEqual(await primary.removeNext(), { state: "queue-removed", topic });
        primary.clearHistory();
      }

      // All queues confirmed absent with complete original removal history -> delivery review needed.
      const complete = await inspectQueueRemoval(primary.inspectionInput());
      assert.deepEqual(complete, {
        state: "review-delivery",
        merged,
        database,
      });
      assertSafeAdvisory(complete);
      assert.deepEqual(primary.writes, []);

      // A missing or soft-deleted removal journal entry refuses review-delivery even when all queues are absent.
      const lastJournal = primary.journalEntry(previewQueueTopics.at(-1));
      const savedLast = lastJournal.live;
      lastJournal.live = undefined;
      assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
      lastJournal.live = savedLast;
      lastJournal.softDeleted.push("91234");
      assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
      lastJournal.softDeleted.pop();
      assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), complete);

      // Sibling PR remains untouched at the first queue.
      sibling.clearHistory();
      assert.deepEqual(await inspectQueueRemoval(sibling.inspectionInput()), siblingBefore);
      assert.deepEqual(sibling.writes, []);

      // Once delivery retirement starts (e.g. a worker invoker grant disappears), refuse cleanly.
      const invokerKey = previewStateKey(
        primary.desired.environment_id,
        previewServiceInvokerLogicalIds["tasks-worker"],
      );
      queues.objects.delete(invokerKey);
      assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
      assert.deepEqual(primary.writes, []);
    });
  }
});

describe("inspectQueueRemoval: interrupted marker finalization", () => {
  test("advises finish-queue-marker only for a new run after the prior run completed, including on the last queue", async () => {
    const { primary, queues } = await standaloneQueueRemovalFixture({ merged: true, database: "absent" });

    // Remove the first queue normally, then interrupt the second queue.
    assert.deepEqual(await primary.removeNext(), { state: "queue-removed", topic: previewQueueTopics[0] });
    const interrupted = await primary.interruptNext();
    const topic = interrupted.topic;
    assert.equal(topic, previewQueueTopics[1]);

    // Same run cannot finalize its own interrupted marker.
    primary.clearHistory();
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    assert.deepEqual(primary.writes, []);

    // A new run while the prior attempt is still in_progress or malformed must be refused.
    const { previous } = primary.advanceRun({ priorStatus: "in_progress", priorConclusion: null });
    const completedSnapshot = { ...previous, status: "completed", conclusion: "failure" };
    for (const badPrior of [
      { status: "in_progress", conclusion: null },
      { status: "completed", conclusion: null },
      { run_attempt: 2 },
      { head_sha: sha("9") },
      { workflow_id: 999999 },
    ]) {
      Object.assign(previous, completedSnapshot, badPrior);
      assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    }

    // Once the prior run finished cleanly at its recorded commit, advise marker finalization.
    Object.assign(previous, completedSnapshot);
    primary.clearHistory();
    const advised = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(advised, {
      state: "finish-queue-marker",
      topic,
      merged: true,
      database: "absent",
    });
    assertSafeAdvisory(advised);
    assert.deepEqual(primary.writes, []);

    // Tampered marker generation, marker body or journal history refuses cleanly.
    const row = queues.objects.get(primary.rowKey(topic));
    const savedGen = row.generation;
    row.generation = "999999";
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    row.generation = savedGen;

    const savedBody = structuredClone(row.body);
    row.body = { ...savedBody, status: "created" };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    row.body = { ...savedBody, instanceId: "tampered" };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    row.body = savedBody;

    const jEntry = primary.journalEntry(topic);
    jEntry.softDeleted.push("88888");
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    jEntry.softDeleted.pop();

    const savedLive = jEntry.live;
    jEntry.live = undefined;
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    jEntry.live = savedLive;

    // After finalizing the marker, normal queue removal resumes at topic 2.
    assert.deepEqual(await primary.finishMarker(), { state: "queue-marker-removed", topic });
    primary.clearHistory();
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), {
      state: "remove-next-queue",
      topic: previewQueueTopics[2],
      merged: true,
      database: "absent",
    });
    assert.deepEqual(primary.writes, []);

    // Advance through the remaining queues and interrupt the FINAL queue.
    for (const nextTopic of previewQueueTopics.slice(2, -1)) {
      assert.deepEqual(await primary.removeNext(), { state: "queue-removed", topic: nextTopic });
    }
    const lastInterrupted = await primary.interruptNext();
    const lastTopic = previewQueueTopics.at(-1);
    assert.equal(lastInterrupted.topic, lastTopic);
    primary.advanceRun({ priorStatus: "completed", priorConclusion: "cancelled" });
    primary.clearHistory();

    // Must advise marker finalization (NOT review-delivery) while the last marker remains.
    const lastAdvised = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(lastAdvised, {
      state: "finish-queue-marker",
      topic: lastTopic,
      merged: true,
      database: "absent",
    });
    assertSafeAdvisory(lastAdvised);
    assert.deepEqual(primary.writes, []);

    // After finalizing the last marker, report review-delivery.
    assert.deepEqual(await primary.finishMarker(), { state: "queue-marker-removed", topic: lastTopic });
    primary.clearHistory();
    const finalAdvised = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(finalAdvised, {
      state: "review-delivery",
      merged: true,
      database: "absent",
    });
    assertSafeAdvisory(finalAdvised);
    assert.deepEqual(primary.writes, []);
  });

  test("a surviving interrupted queue refuses when empty, waits when draining with database, and alerts when database is absent", async () => {
    const { primary, queues, suite } = await standaloneQueueRemovalFixture({ merged: false, database: "present" });
    const { topic } = await primary.interruptNext({ conflict: true });
    primary.advanceRun();
    primary.clearHistory();

    // Surviving empty queue with deleting marker -> ambiguous -> refused.
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    assert.deepEqual(primary.writes, []);

    // Pending task on surviving interrupted queue + database present -> safe wait (no closed_at).
    const fullName = primary.queueName(topic);
    queues.tasks.set(fullName, { tasks: [{ name: `${fullName}/tasks/t1` }] });
    const waiting = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(waiting, {
      state: "wait",
      reason: "queue-draining",
      merged: false,
      database: "present",
    });
    assertSafeAdvisory(waiting);
    assert.deepEqual(primary.writes, []);

    // Pending task on surviving interrupted queue + database absent -> alert wins.
    suite.world.branches.delete(primary.approval.neon_branch_id);
    const alert = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(alert, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    assertSafeAdvisory(alert);
    assert.deepEqual(primary.writes, []);
  });
});

describe("inspectQueueRemoval: wait and alert preservation", () => {
  test("preserves queue-draining and build-owned waits without raw timestamps and prioritizes database-retired-with-work alert", async () => {
    const { primary, queues, suite } = await standaloneQueueRemovalFixture({ merged: true, database: "present" });
    const firstQueue = primary.queueName(previewQueueTopics[0]);

    // Pending task + database present -> queue-draining wait.
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t1` }] });
    primary.clearHistory();
    const draining = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(draining, {
      state: "wait",
      reason: "queue-draining",
      merged: true,
      database: "present",
    });
    assertSafeAdvisory(draining);
    assert.deepEqual(primary.writes, []);

    // Claimed build + database present -> build-owned wait.
    queues.tasks.delete(firstQueue);
    const buildEntry = primary.item.candidate.entry;
    buildEntry.record.owner = {
      run_id: "99999",
      run_attempt: "1",
      workflow_sha: sha("f"),
      head_sha: primary.desired.version.head_sha,
    };
    const buildOwnedPresent = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(buildOwnedPresent, {
      state: "wait",
      reason: "build-owned",
      merged: true,
      database: "present",
    });
    assertSafeAdvisory(buildOwnedPresent);

    // Claimed build + database absent + empty queues -> build-owned wait.
    suite.world.branches.delete(primary.approval.neon_branch_id);
    const buildOwnedAbsent = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(buildOwnedAbsent, {
      state: "wait",
      reason: "build-owned",
      merged: true,
      database: "absent",
    });
    assertSafeAdvisory(buildOwnedAbsent);

    // Pending task + database absent -> alert wins over build-owned, missing drain, and false stop attestation!
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t2` }] });
    primary.state.stopped = false;
    const savedDrain = primary.drainEntry().live;
    primary.drainEntry().live = undefined;
    const alert = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(alert, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    assertSafeAdvisory(alert);
    primary.drainEntry().live = savedDrain;
    primary.state.stopped = true;
    buildEntry.record.owner = null;
    queues.tasks.delete(firstQueue);

    // Alert appearing mid-flight (between pass 1 and pass 2) still surfaces as alert!
    let tripped = false;
    primary.hooks.stopped = () => {
      if (!tripped) {
        tripped = true;
        queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/late` }] });
      }
      return true;
    };
    const midFlightAlert = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(midFlightAlert, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    assertSafeAdvisory(midFlightAlert);
    assert.deepEqual(primary.writes, []);
  });
});

describe("inspectQueueRemoval: strict input validation and least privilege", () => {
  test("rejects write callbacks, extra credentials, overrides, proxies, getters, malformed/colliding tokens and mode-off before any I/O", async () => {
    const { primary } = await standaloneQueueRemovalFixture({ merged: false, database: "present" });
    const valid = primary.inspectionInput();
    primary.clearHistory();

    let getterCalls = 0;
    const getter = {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "unexpected";
      },
    };

    const unexpectedFields = [
      "authorizeQueueRemoval",
      "authorizeMarkerCleanup",
      "authorizeDrain",
      "authorizeShutdown",
      "authorizeRetirement",
      "authorize",
      "apply",
      "finish",
      "remove",
      "write",
      "retirementAccessToken",
      "deploymentRequestToken",
      "approvalWriterToken",
      "vercelRemovalAccessToken",
      "readPr",
      "readLease",
      "checkReview",
      "topic",
      "marker",
      "desired",
      "record",
      "snapshot",
      "now",
    ];

    const invalidInputs = [
      null,
      undefined,
      "string",
      42,
      [],
      new Proxy(valid, {}),
      { ...valid, env: new Proxy(valid.env, {}) },
      { ...valid, credentials: new Proxy(valid.credentials, {}) },
      { ...valid, request: new Proxy(valid.request, {}) },
      { ...valid, connectCoordinator: new Proxy(valid.connectCoordinator, {}) },
      { ...valid, verifyPublishersStopped: new Proxy(valid.verifyPublishersStopped, {}) },
      Object.assign(Object.create({ inherited: true }), valid),
      { ...valid, [Symbol("extra")]: true },
      Object.defineProperty({ ...valid }, "hidden", { value: "x" }),
      Object.defineProperty({ ...valid }, "journalAccessToken", getter),
      Object.defineProperty({ ...valid }, "bindingJournalToken", getter),
      { ...valid, env: Object.defineProperty({ ...valid.env }, "PR_NUMBER", getter) },
      { ...valid, credentials: Object.defineProperty({ ...valid.credentials }, "GH_TOKEN", getter) },
      // Extra/write/override fields
      ...unexpectedFields.map((field) => ({ ...valid, [field]: () => true })),
      // Extra Vercel credentials must not be accepted
      {
        ...valid,
        credentials: {
          ...valid.credentials,
          VERCEL_CLIENT_ID: "stub-id",
          VERCEL_CLIENT_SECRET: "stub-secret",
          VERCEL_INSTALLATION_ID: "stub-inst",
        },
      },
      // Missing required fields
      ...[
        "env",
        "credentials",
        "workflowId",
        "neonProjectId",
        "request",
        "connectCoordinator",
        "approvalAccessToken",
        "sandboxAccessToken",
        "receiptAccessToken",
        "journalAccessToken",
        "verifyPublishersStopped",
      ].map((field) => {
        const copy = { ...valid };
        delete copy[field];
        return copy;
      }),
      // Partial or undefined optional mode tokens
      { ...valid, changeAccessToken: "synthetic-change-only" },
      { ...valid, progressAccessToken: "synthetic-progress-only" },
      { ...valid, changeAccessToken: undefined, progressAccessToken: undefined },
      { ...valid, changeAccessToken: "synthetic-change", progressAccessToken: undefined },
      { ...valid, bindingJournalToken: undefined },
      { ...valid, bindingJournalToken: "" },
      { ...valid, bindingJournalToken: valid.journalAccessToken },
      // Colliding or invalid tokens
      { ...valid, journalAccessToken: valid.receiptAccessToken },
      { ...valid, journalAccessToken: valid.approvalAccessToken },
      { ...valid, journalAccessToken: valid.sandboxAccessToken },
      { ...valid, journalAccessToken: valid.credentials.GH_TOKEN },
      { ...valid, approvalAccessToken: valid.sandboxAccessToken },
      { ...valid, receiptAccessToken: valid.credentials.NEON_API_KEY },
      { ...valid, journalAccessToken: "bad token with space" },
      { ...valid, credentials: { GH_TOKEN: valid.credentials.NEON_API_KEY, NEON_API_KEY: valid.credentials.NEON_API_KEY } },
      { ...valid, env: { ...valid.env, WORKSPACE_PREVIEW_APPROVAL_WRITER: "unexpected" } },
      { ...valid, env: { ...valid.env, VERCEL_CLIENT_SECRET: "unexpected" } },
      // Mode off / untrusted env
      { ...valid, env: { ...valid.env, WORKSPACE_PREVIEW_MODE: "off" } },
      { ...valid, env: { ...valid.env, WORKSPACE_PREVIEW_MODE: "" } },
      { ...valid, env: { ...valid.env, GITHUB_EVENT_NAME: "pull_request_target" } },
      { ...valid, env: { ...valid.env, GITHUB_REF: "refs/heads/feat/other" } },
      { ...valid, env: { ...valid.env, GITHUB_REF_PROTECTED: "false" } },
      { ...valid, env: { ...valid.env, GITHUB_REPOSITORY: "other/repo" } },
      { ...valid, env: { ...valid.env, GITHUB_RUN_ATTEMPT: "2" } },
      { ...valid, env: { ...valid.env, GITHUB_RUN_ID: "not-decimal" } },
      { ...valid, env: { ...valid.env, PR_NUMBER: Number(valid.env.PR_NUMBER) } },
      { ...valid, env: { ...valid.env, HEAD_SHA: "not-a-sha" } },
      { ...valid, workflowId: "abc" },
      { ...valid, neonProjectId: "bad project" },
    ];

    for (const bad of invalidInputs) {
      assert.deepEqual(await inspectQueueRemoval(bad), expectedUnknown);
    }

    assert.equal(getterCalls, 0);
    assert.deepEqual(primary.calls, []);
    assert.deepEqual(primary.coordinatorCalls, []);
    assert.deepEqual(primary.stopCalls, []);

    // Synchronous mutation of caller objects after invocation does not affect the result.
    const mutableEnv = { ...valid.env };
    const mutableCredentials = { ...valid.credentials };
    const mutableInput = { ...valid, env: mutableEnv, credentials: mutableCredentials };
    const pending = inspectQueueRemoval(mutableInput);
    mutableEnv.WORKSPACE_PREVIEW_MODE = "off";
    mutableEnv.HEAD_SHA = sha("f");
    mutableCredentials.GH_TOKEN = "mutated";
    mutableInput.journalAccessToken = "mutated";
    assert.deepEqual(await pending, {
      state: "remove-next-queue",
      topic: previewQueueTopics[0],
      merged: false,
      database: "present",
    });
    assert.deepEqual(primary.writes, []);
  });
});

describe("inspectQueueRemoval: authority, evidence integrity and double-verification drift", () => {
  test("refuses missing review, invalid stop attestation, remaining grants, tampered history and mid-flight drift", async () => {
    const { primary, queues } = await standaloneQueueRemovalFixture({ merged: false, database: "present" });
    const [firstTopic, secondTopic] = previewQueueTopics;

    // Real GitHub environment review approval required.
    primary.state.approveReview = false;
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.state.approveReview = true;

    // Active run and coordinator lease required.
    primary.activeRun.status = "completed";
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.activeRun.status = "in_progress";

    primary.state.leaseHeld = false;
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.state.leaseHeld = true;

    // Real stop attestation required; non-true values and throws refuse safely.
    for (const answer of [false, 1, "true", {}, null, undefined]) {
      assert.deepEqual(
        await inspectQueueRemoval(primary.inspectionInput({ verifyPublishersStopped: async () => answer })),
        expectedUnknown,
      );
    }
    assert.deepEqual(
      await inspectQueueRemoval(
        primary.inspectionInput({
          verifyPublishersStopped: async () => {
            throw new Error("secret-in-error");
          },
        }),
      ),
      expectedUnknown,
    );

    // Remaining enqueue grants refuse.
    const firstName = primary.queueName(firstTopic);
    const savedPolicy = queues.queuePolicies.get(firstName);
    queues.queuePolicies.set(firstName, {
      version: 1,
      etag: "BwU=",
      bindings: [
        {
          role: "roles/cloudtasks.enqueuer",
          members: previewQueueEnqueuers[firstTopic].map((role) => member(primary.desired, role)),
        },
      ],
    });
    const deployedGrants = deployQueueGrants(queues, primary.desired, [firstTopic]);
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    queues.queuePolicies.set(firstName, savedPolicy);
    for (const key of Object.values(deployedGrants[firstTopic])) queues.objects.delete(key);

    // Reopened PR refuses.
    primary.pr.state = "open";
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.pr.state = "closed";

    // Unconfirmed / tampered drain refuses.
    const savedConf = primary.confirmationEntry().live;
    primary.confirmationEntry().live = undefined;
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.confirmationEntry().live = savedConf;

    // Surviving queue with soft-deleted journal history refuses.
    primary.journalEntry(secondTopic).softDeleted.push("55555");
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.journalEntry(secondTopic).softDeleted.pop();

    // Unexplained queue absence without journal intent refuses.
    const savedRow = queues.objects.get(primary.rowKey(firstTopic));
    const savedQueue = queues.queues.get(firstName);
    queues.objects.delete(primary.rowKey(firstTopic));
    queues.queues.delete(firstName);
    queues.queuePolicies.delete(firstName);
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    queues.objects.set(primary.rowKey(firstTopic), savedRow);
    queues.queues.set(firstName, savedQueue);
    queues.queuePolicies.set(firstName, savedPolicy);

    // Mid-flight drift between pass 1 and pass 2 refuses!
    // 1. Stop attestation flips true -> false on second pass.
    let stopCount = 0;
    primary.hooks.stopped = () => {
      stopCount += 1;
      return stopCount <= 2;
    };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    assert.ok(stopCount >= 3);
    primary.hooks.stopped = undefined;

    // 2. PR reopens between pass 1 and pass 2.
    let reopenArmed = 0;
    primary.hooks.stopped = () => {
      reopenArmed += 1;
      if (reopenArmed === 2) primary.pr.state = "open";
      return true;
    };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.pr.state = "closed";
    primary.hooks.stopped = undefined;

    // 3. Lease lost between pass 1 and pass 2.
    let leaseArmed = 0;
    primary.hooks.stopped = () => {
      leaseArmed += 1;
      if (leaseArmed === 2) primary.state.leaseHeld = false;
      return true;
    };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.state.leaseHeld = true;
    primary.hooks.stopped = undefined;

    // 4. Queue removal journal soft-deleted between pass 1 and pass 2.
    let journalArmed = 0;
    primary.hooks.stopped = () => {
      journalArmed += 1;
      if (journalArmed === 2) primary.journalEntry(secondTopic).softDeleted.push("77777");
      return true;
    };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    primary.journalEntry(secondTopic).softDeleted.pop();
    primary.hooks.stopped = undefined;

    // 5. Transport throwing error with secret text never leaks it.
    primary.hooks.intercept = () => {
      throw new Error("secret-in-error-transport");
    };
    const transportFailure = await inspectQueueRemoval(primary.inspectionInput());
    assert.deepEqual(transportFailure, expectedUnknown);
    assertSafeAdvisory(transportFailure);
    primary.hooks.intercept = undefined;

    // Unexpected bindingJournalToken on a standalone preview refuses cleanly.
    assert.deepEqual(
      await inspectQueueRemoval(primary.inspectionInput({ bindingJournalToken: "synthetic-unexpected-binding" })),
      expectedUnknown,
    );

    // Tampered earlier removal journal chain refuses on a partially removed stage.
    assert.deepEqual(await primary.removeNext(), { state: "queue-removed", topic: firstTopic });
    const firstJournal = primary.journalEntry(firstTopic);
    const savedFirstBytes = firstJournal.live.bytes;
    const parsedFirst = JSON.parse(new TextDecoder().decode(savedFirstBytes));
    firstJournal.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...parsedFirst, before_digest: "d".repeat(64) }),
    );
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    firstJournal.live.bytes = savedFirstBytes;

    // Clean state advances to second topic after restoring history.
    primary.clearHistory();
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), {
      state: "remove-next-queue",
      topic: secondTopic,
      merged: false,
      database: "present",
    });
    assert.deepEqual(primary.writes, []);
  });

  test("refuses interrupted marker when prior run drifts between pass 1 and pass 2", async () => {
    const { primary } = await standaloneQueueRemovalFixture({ merged: true, database: "absent" });
    await primary.interruptNext();
    const { previous } = primary.advanceRun({ priorStatus: "completed", priorConclusion: "failure" });

    let checks = 0;
    primary.hooks.stopped = () => {
      checks += 1;
      if (checks === 2) previous.run_attempt = 2;
      return true;
    };
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), expectedUnknown);
    assert.ok(checks >= 2);
    previous.run_attempt = 1;
    primary.hooks.stopped = undefined;

    primary.clearHistory();
    assert.deepEqual(await inspectQueueRemoval(primary.inspectionInput()), {
      state: "finish-queue-marker",
      topic: previewQueueTopics[0],
      merged: true,
      database: "absent",
    });
    assert.deepEqual(primary.writes, []);
  });
});
