// Synthetic offline tests for `inspectPreviewDeliveryStep`: strict reader-only
// input boundary, alert priority, safe wait preservation, authority/evidence
// checks, started-intent refusal, mid-flight drift refusal, and updated /
// installed mode verification with zero writes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewDeliverySteps,
  previewQueueEnqueuers,
  previewQueueTopics,
  previewServiceInvokerLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { recordPreviewDrain } from "./drain-controller.mjs";
import {
  accessToken as journalWorldToken,
  bucket as stateBucket,
  encode,
  json,
  sha,
  world as recordWorld,
} from "./drain-receipt.test-utils.mjs";
import { inspectPreviewDeliveryStep } from "./inspect-delivery-step.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { deployQueueGrants } from "./published-queues.test-utils.mjs";
import { standaloneQueueRemovalFixture } from "./queue-removal-controller.test-utils.mjs";
import { member } from "./queue.test-utils.mjs";
import {
  imageRepositoryStepId,
  recordRetirementStepIds,
  retirementKey,
  retirementSchema,
} from "./retirement-record.mjs";

const expectedUnknown = Object.freeze({
  state: "unknown",
  reason: "delivery-step-unverified",
});

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|policy_etag|closed_at|observed_at|before_digest|after_digest|approval_digest|marker_generation|marker_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

function assertSafeAdvisory(result) {
  assert.doesNotMatch(JSON.stringify(result), leakPattern);
  const expectedKeys =
    result.state === "unknown" || result.state === "alert"
      ? ["reason", "state"]
      : result.state === "wait"
        ? ["database", "merged", "reason", "state"]
        : result.state === "review-registry"
          ? ["database", "merged", "state"]
          : ["database", "merged", "state", "step"];
  assert.deepEqual(Object.keys(result).sort(), expectedKeys);
}

const metadataFromObserved = ({ url }, entry) => {
  if (!entry.live) return;
  const name = decodeURIComponent(url.pathname.split("/").at(-1));
  const { observed_at } = JSON.parse(new TextDecoder().decode(entry.live.bytes));
  return json(200, { bucket: stateBucket, name, generation: entry.live.generation, timeCreated: observed_at });
};

function attachRetirementStore(fixture, token = "synthetic-delivery-retirement-reader") {
  const retirementStore = recordWorld({ hooks: { metadata: metadataFromObserved } });
  const deliveryInput = (overrides = {}) => {
    const base = fixture.inspectionInput();
    const request = async (input, init = {}) => {
      const auth = new Headers(init.headers).get("authorization");
      if (auth === `Bearer ${token}`) {
        return retirementStore.request(input, {
          ...init,
          headers: { ...init.headers, Authorization: `Bearer ${journalWorldToken}` },
        });
      }
      return base.request(input, init);
    };
    return {
      ...base,
      request,
      retirementAccessToken: token,
      ...overrides,
    };
  };
  const retirementEntry = (stepId, phase) =>
    retirementStore.at(retirementKey(fixture.desired.environment_id, stepId, phase));
  return { retirementStore, deliveryInput, retirementEntry, retirementAccessToken: token };
}

async function prepareStandaloneDelivery({ merged, database }) {
  const fixture = await standaloneQueueRemovalFixture({ merged, database: "present" });
  const { primary, suite } = fixture;
  // `delivery-foundation` requires a valid base64 IAM policy etag on the
  // database secret; re-record the drain receipt with that policy etag before
  // closing the PR and removing all queues.
  primary.item.accessPolicy.etag = "AQI=";
  primary.drainEntry().live = undefined;
  primary.confirmationEntry().live = undefined;
  const closedPr = structuredClone(primary.pr);
  Object.assign(primary.pr, { state: "open", closed_at: null, merged: false, merged_at: null });
  const base = primary.inspectionInput();
  assert.deepEqual(
    await recordPreviewDrain({
      ...base,
      credentials: primary.item.options.credentials,
      authorizeDrain: async () => true,
    }),
    { state: "drain-recorded" },
  );
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const receiptEntry = primary.drainEntry();
  const receiptBody = { ...JSON.parse(new TextDecoder().decode(receiptEntry.live.bytes)), observed_at: earlier };
  receiptEntry.live.bytes = encode(receiptBody);
  const confEntry = primary.confirmationEntry();
  const confBody = {
    ...JSON.parse(new TextDecoder().decode(confEntry.live.bytes)),
    receipt_digest: evidenceDigest(receiptBody),
    observed_at: earlier,
  };
  confEntry.live.bytes = encode(confBody);
  Object.assign(primary.pr, closedPr);
  if (database === "absent") suite.world.branches.delete(primary.approval.neon_branch_id);
  for (const topic of previewQueueTopics) {
    assert.deepEqual(await primary.removeNext(), { state: "queue-removed", topic });
  }
  return fixture;
}

describe("inspectPreviewDeliveryStep: strict input validation and least privilege", () => {
  test("rejects write callbacks, authorizers, extra credentials, overrides, proxies, getters, malformed/colliding tokens and mode-off before any I/O", async () => {
    const { primary } = await standaloneQueueRemovalFixture({ merged: false, database: "present" });
    const { deliveryInput } = attachRetirementStore(primary);
    const valid = deliveryInput();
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
      "authorizeRetirement",
      "recordRetirementAccess",
      "authorizeQueueRemoval",
      "authorizeMarkerCleanup",
      "authorizeRegistryRemoval",
      "verifyRegistryUnused",
      "authorizeDrain",
      "authorizeShutdown",
      "authorize",
      "apply",
      "finish",
      "remove",
      "write",
      "deploymentRequestToken",
      "approvalWriterToken",
      "vercelRemovalAccessToken",
      "readPr",
      "readLease",
      "checkReview",
      "step",
      "next",
      "mode",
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
      Object.defineProperty({ ...valid }, "retirementAccessToken", getter),
      Object.defineProperty({ ...valid }, "journalAccessToken", getter),
      Object.defineProperty({ ...valid }, "bindingJournalToken", getter),
      { ...valid, env: Object.defineProperty({ ...valid.env }, "PR_NUMBER", getter) },
      { ...valid, credentials: Object.defineProperty({ ...valid.credentials }, "GH_TOKEN", getter) },
      ...unexpectedFields.map((field) => ({ ...valid, [field]: () => true })),
      {
        ...valid,
        credentials: {
          ...valid.credentials,
          VERCEL_CLIENT_ID: "stub-id",
          VERCEL_CLIENT_SECRET: "stub-secret",
          VERCEL_INSTALLATION_ID: "stub-inst",
        },
      },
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
        "retirementAccessToken",
        "verifyPublishersStopped",
      ].map((field) => {
        const copy = { ...valid };
        delete copy[field];
        return copy;
      }),
      // Partial or malformed optional mode tokens
      { ...valid, changeAccessToken: "synthetic-change-only" },
      { ...valid, progressAccessToken: "synthetic-progress-only" },
      { ...valid, changeAccessToken: undefined, progressAccessToken: undefined },
      { ...valid, changeAccessToken: "synthetic-change", progressAccessToken: undefined },
      { ...valid, bindingJournalToken: undefined },
      { ...valid, bindingJournalToken: "" },
      { ...valid, bindingJournalToken: valid.retirementAccessToken },
      { ...valid, bindingJournalToken: valid.journalAccessToken },
      // Colliding or invalid tokens
      { ...valid, retirementAccessToken: "" },
      { ...valid, retirementAccessToken: "bad token with space" },
      { ...valid, retirementAccessToken: valid.journalAccessToken },
      { ...valid, retirementAccessToken: valid.receiptAccessToken },
      { ...valid, retirementAccessToken: valid.approvalAccessToken },
      { ...valid, retirementAccessToken: valid.sandboxAccessToken },
      { ...valid, retirementAccessToken: valid.credentials.GH_TOKEN },
      { ...valid, retirementAccessToken: valid.credentials.NEON_API_KEY },
      { ...valid, journalAccessToken: valid.receiptAccessToken },
      { ...valid, approvalAccessToken: valid.sandboxAccessToken },
      { ...valid, credentials: { GH_TOKEN: valid.credentials.NEON_API_KEY, NEON_API_KEY: valid.credentials.NEON_API_KEY } },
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
      const result = await inspectPreviewDeliveryStep(bad);
      assert.deepEqual(result, expectedUnknown);
      assertSafeAdvisory(result);
    }

    assert.equal(getterCalls, 0);
    assert.deepEqual(primary.calls, []);
    assert.deepEqual(primary.coordinatorCalls, []);
    assert.deepEqual(primary.stopCalls, []);
  });
});

describe("inspectPreviewDeliveryStep: wait, alert priority and pre-delivery refusal", () => {
  test("preserves waits safely without timestamps, prioritizes database-retired-with-work alert, and refuses while queues remain", async () => {
    const { primary, queues, suite } = await standaloneQueueRemovalFixture({ merged: true, database: "present" });
    const { deliveryInput } = attachRetirementStore(primary);
    const firstQueue = primary.queueName(previewQueueTopics[0]);

    // Before queues are removed (quiet planned state) -> refuses cleanly.
    primary.clearHistory();
    const whileQueuesRemain = await inspectPreviewDeliveryStep(deliveryInput());
    assert.deepEqual(whileQueuesRemain, expectedUnknown);
    assertSafeAdvisory(whileQueuesRemain);
    assert.deepEqual(primary.writes, []);

    // Remaining enqueue grants also refuse cleanly.
    const firstTopic = previewQueueTopics[0];
    const savedPolicy = queues.queuePolicies.get(firstQueue);
    queues.queuePolicies.set(firstQueue, {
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
    assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
    queues.queuePolicies.set(firstQueue, savedPolicy);
    for (const key of Object.values(deployedGrants[firstTopic])) queues.objects.delete(key);

    // Pending task + database present -> safe wait without closed_at.
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t1` }] });
    primary.clearHistory();
    const draining = await inspectPreviewDeliveryStep(deliveryInput());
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
    const buildOwnedPresent = await inspectPreviewDeliveryStep(deliveryInput());
    assert.deepEqual(buildOwnedPresent, {
      state: "wait",
      reason: "build-owned",
      merged: true,
      database: "present",
    });
    assertSafeAdvisory(buildOwnedPresent);

    // Claimed build + database absent (empty queues) -> build-owned wait.
    suite.world.branches.delete(primary.approval.neon_branch_id);
    const buildOwnedAbsent = await inspectPreviewDeliveryStep(deliveryInput());
    assert.deepEqual(buildOwnedAbsent, {
      state: "wait",
      reason: "build-owned",
      merged: true,
      database: "absent",
    });
    assertSafeAdvisory(buildOwnedAbsent);

    // Pending task + database absent -> alert wins over build-owned, missing drain, and false stop attestation.
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t2` }] });
    primary.state.stopped = false;
    const savedDrain = primary.drainEntry().live;
    primary.drainEntry().live = undefined;
    const alert = await inspectPreviewDeliveryStep(deliveryInput());
    assert.deepEqual(alert, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    assertSafeAdvisory(alert);
    primary.drainEntry().live = savedDrain;
    primary.state.stopped = true;
    buildEntry.record.owner = null;
    queues.tasks.delete(firstQueue);
    assert.deepEqual(primary.writes, []);

    // Alert appearing mid-flight (between pass 1 and pass 2) still surfaces as alert.
    let neonReads = 0;
    primary.hooks.intercept = (url) => {
      if (url.hostname === "console.neon.tech") {
        neonReads += 1;
        if (neonReads === 2) {
          queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/late` }] });
        }
      }
    };
    const midFlightAlert = await inspectPreviewDeliveryStep(deliveryInput());
    assert.equal(neonReads >= 2, true);
    assert.deepEqual(midFlightAlert, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    assertSafeAdvisory(midFlightAlert);
    assert.deepEqual(primary.writes, []);
    queues.tasks.delete(firstQueue);
    primary.hooks.intercept = undefined;
  });
});

describe("inspectPreviewDeliveryStep: standalone post-queue inspection, started intents and drift", () => {
  for (const [merged, database] of [
    [true, "absent"],
    [false, "present"],
  ]) {
    test(`advises the first delivery step after queue removal and refuses mutation, started intent or drift (merged=${merged}, database=${database})`, async () => {
      const { primary, sibling, queues, suite } = await prepareStandaloneDelivery({ merged, database });
      const { deliveryInput, retirementEntry } = attachRetirementStore(primary, `synthetic-ret-${merged}`);
      const siblingRet = attachRetirementStore(sibling, `synthetic-ret-sib-${merged}`);
      primary.clearHistory();

      // Sibling still has queues -> refuses cleanly without touching primary.
      assert.deepEqual(await inspectPreviewDeliveryStep(siblingRet.deliveryInput()), expectedUnknown);
      assert.deepEqual(sibling.writes, []);

      // Primary has all queues removed -> advises first canonical delivery step.
      const firstStep = previewDeliverySteps[0].id;
      const advised = await inspectPreviewDeliveryStep(deliveryInput());
      assert.deepEqual(advised, {
        state: "retire-delivery-step",
        step: firstStep,
        merged,
        database,
      });
      assertSafeAdvisory(advised);
      assert.deepEqual(primary.writes, []);
      assert.ok(primary.stopCalls.length >= 3);
      assert.deepEqual(primary.stopCalls[0], {
        environment_id: primary.desired.environment_id,
        head_sha: primary.desired.version.head_sha,
        deployment_id: primary.approval.vercel_deployment_id,
      });

      // Synchronous mutation of caller objects after invocation does not affect the result.
      const valid = deliveryInput();
      const mutableEnv = { ...valid.env };
      const mutableCredentials = { ...valid.credentials };
      const mutableInput = { ...valid, env: mutableEnv, credentials: mutableCredentials };
      const pending = inspectPreviewDeliveryStep(mutableInput);
      mutableEnv.WORKSPACE_PREVIEW_MODE = "off";
      mutableEnv.HEAD_SHA = sha("f");
      mutableCredentials.GH_TOKEN = "mutated";
      mutableInput.retirementAccessToken = "mutated";
      assert.deepEqual(await pending, advised);
      assert.deepEqual(primary.writes, []);

      // Real GitHub review approval, active run, lease and stop attestation are required.
      primary.state.approveReview = false;
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.state.approveReview = true;

      primary.activeRun.status = "completed";
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.activeRun.status = "in_progress";

      primary.state.leaseHeld = false;
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.state.leaseHeld = true;

      for (const answer of [false, 1, "true", {}, null, undefined]) {
        assert.deepEqual(
          await inspectPreviewDeliveryStep(deliveryInput({ verifyPublishersStopped: async () => answer })),
          expectedUnknown,
        );
      }
      assert.deepEqual(
        await inspectPreviewDeliveryStep(
          deliveryInput({
            verifyPublishersStopped: async () => {
              throw new Error("secret-in-error");
            },
          }),
        ),
        expectedUnknown,
      );

      // Reopened PR refuses.
      primary.pr.state = "open";
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.pr.state = "closed";

      // Unexpected bindingJournalToken or publication tokens on standalone initial preview refuse.
      assert.deepEqual(
        await inspectPreviewDeliveryStep(deliveryInput({ bindingJournalToken: "synthetic-unexpected-binding" })),
        expectedUnknown,
      );
      assert.deepEqual(
        await inspectPreviewDeliveryStep(
          deliveryInput({
            changeAccessToken: "synthetic-unexpected-change",
            progressAccessToken: "synthetic-unexpected-progress",
          }),
        ),
        expectedUnknown,
      );

      // Missing or soft-deleted queue removal journal refuses.
      const lastQueueJournal = primary.journalEntry(previewQueueTopics.at(-1));
      lastQueueJournal.softDeleted.push("91234");
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      lastQueueJournal.softDeleted.pop();

      // Started intent (intent present without completion) on first step or image-repository refuses.
      const started = retirementEntry(firstStep, "intent");
      started.live = {
        generation: "501",
        bytes: encode({ schema: retirementSchema, step_id: firstStep, phase: "intent", observed_at: new Date().toISOString() }),
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      started.live = undefined;

      // Soft-deleted retirement journal on a future step or record step refuses.
      for (const stepId of [previewDeliverySteps[1].id, imageRepositoryStepId, recordRetirementStepIds[0]]) {
        const entry = retirementEntry(stepId, "intent");
        entry.softDeleted.push("55555");
        assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
        entry.softDeleted.pop();
      }

      // Mid-flight drift between pass 1 and pass 2 refuses!
      // 1. Stop attestation flips true -> false on a later check.
      let stopChecks = 0;
      primary.hooks.stopped = () => {
        stopChecks += 1;
        return stopChecks <= 2;
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      assert.ok(stopChecks >= 3);
      primary.hooks.stopped = undefined;

      // 2. PR reopens between pass 1 and pass 2.
      let reopenCount = 0;
      primary.hooks.stopped = () => {
        reopenCount += 1;
        if (reopenCount === 2) primary.pr.state = "open";
        return true;
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.pr.state = "closed";
      primary.hooks.stopped = undefined;

      // 3. Lease lost on final check after pass 2.
      let totalStops = 0;
      primary.hooks.stopped = () => {
        totalStops += 1;
        return true;
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), advised);
      assert.ok(totalStops >= 3);
      let seenStops = 0;
      primary.hooks.stopped = () => {
        seenStops += 1;
        if (seenStops === totalStops) primary.state.leaseHeld = false;
        return true;
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      primary.state.leaseHeld = true;
      primary.hooks.stopped = undefined;

      // 4. Neon branch disappears mid-flight when database was present.
      if (database === "present") {
        let branchDrift = 0;
        const savedBranch = suite.world.branches.get(primary.approval.neon_branch_id);
        primary.hooks.stopped = () => {
          branchDrift += 1;
          if (branchDrift === 2) suite.world.branches.delete(primary.approval.neon_branch_id);
          return true;
        };
        assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
        suite.world.branches.set(primary.approval.neon_branch_id, savedBranch);
        primary.hooks.stopped = undefined;
      }

      // 5. Retirement journal entry becomes unreadable/soft-deleted on final sameHistory recheck.
      let journalDrift = 0;
      primary.hooks.stopped = () => {
        journalDrift += 1;
        if (journalDrift === 2) retirementEntry(firstStep, "intent").softDeleted.push("77777");
        return true;
      };
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      retirementEntry(firstStep, "intent").softDeleted.pop();
      primary.hooks.stopped = undefined;

      // 6. Transport failure with secret text never leaks it.
      primary.hooks.intercept = () => {
        throw new Error("secret-in-error-transport");
      };
      const transportFailure = await inspectPreviewDeliveryStep(deliveryInput());
      assert.deepEqual(transportFailure, expectedUnknown);
      assertSafeAdvisory(transportFailure);
      primary.hooks.intercept = undefined;

      // 7. Missing invoker grant without retirement journal refuses.
      const invokerKey = previewStateKey(
        primary.desired.environment_id,
        previewServiceInvokerLogicalIds["tasks-worker"],
      );
      const savedInvoker = queues.objects.get(invokerKey);
      queues.objects.delete(invokerKey);
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), expectedUnknown);
      queues.objects.set(invokerKey, savedInvoker);

      // 8. Re-verify clean state still advises first delivery step with zero writes.
      primary.clearHistory();
      assert.deepEqual(await inspectPreviewDeliveryStep(deliveryInput()), advised);
      assert.deepEqual(primary.writes, []);
    });
  }
});
