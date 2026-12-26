// Synthetic offline unit tests for `inspectPreviewCleanupStep`: strict
// phase-scoped reader boundaries, zero-I/O refusal on writer/authorize/extra
// fields, proxies/getters/collisions, safe wait preservation and alert priority.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { inspectPreviewCleanupStep } from "./inspect-cleanup-step.mjs";
import { sha } from "./drain-receipt.test-utils.mjs";
import { standaloneQueueRemovalFixture } from "./queue-removal-controller.test-utils.mjs";

const expectedUnknown = Object.freeze({
  state: "unknown",
  reason: "cleanup-step-unverified",
});

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|policy_etag|closed_at|observed_at|before_digest|after_digest|approval_digest|marker_generation|marker_digest|cleanup_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

function assertSafeCleanupOutput(result) {
  assert.doesNotMatch(JSON.stringify(result), leakPattern);
  const expectedKeys =
    result.state === "unknown" || result.state === "alert"
      ? ["reason", "state"]
      : result.state === "wait"
        ? ["database", "merged", "reason", "state"]
        : ["database", "merged", "state"];
  assert.deepEqual(Object.keys(result).sort(), expectedKeys);
}

const frontendCredentials = (credentials) => ({
  ...credentials,
  VERCEL_CLIENT_ID: "synthetic-client-id",
  VERCEL_CLIENT_SECRET: "synthetic-client-secret",
  VERCEL_INSTALLATION_ID: "synthetic-installation-id",
});

function phaseInputs(primary) {
  const base = primary.inspectionInput();
  const registry = {
    ...base,
    phase: "registry",
    retirementAccessToken: "synthetic-retirement-reader",
    verifyRegistryUnused: async () => true,
  };
  const deployments = {
    ...registry,
    phase: "deployments",
    credentials: frontendCredentials(base.credentials),
    deploymentJournalAccessToken: "synthetic-deployment-journal-reader",
    verifyFrontendUnused: async () => true,
  };
  const release = {
    ...deployments,
    phase: "release",
    approvalReleaseAccessToken: "synthetic-approval-release-reader",
    readBranchSettings: async () => ({
      team_id: "team_x",
      project_id: "prj_x",
      head_ref: "feat/x",
      complete: true,
      entries: [],
    }),
    verifyExternalCleanup: async () => true,
  };
  return { registry, deployments, release };
}

describe("inspectPreviewCleanupStep: strict phase-scoped reader boundaries", () => {
  test("rejects wrong phases, write/authorize/extra credentials, proxies, getters, token collisions and mode-off before any I/O", async () => {
    const { primary } = await standaloneQueueRemovalFixture({ merged: false, database: "present" });
    const { registry, deployments, release } = phaseInputs(primary);
    primary.clearHistory();

    let getterCalls = 0;
    const getter = {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "unexpected";
      },
    };

    const invalidInputs = [
      null,
      undefined,
      "registry",
      42,
      [],
      // Missing or invalid phase
      (() => {
        const copy = { ...registry };
        delete copy.phase;
        return copy;
      })(),
      { ...registry, phase: "" },
      { ...registry, phase: "delivery" },
      { ...registry, phase: "__proto__" },
      { ...registry, phase: "toString" },
      Object.defineProperty({ ...registry }, "phase", getter),
      // Proxies, prototypes, symbols, hidden fields and getters
      new Proxy(registry, {}),
      { ...registry, verifyRegistryUnused: new Proxy(registry.verifyRegistryUnused, {}) },
      { ...deployments, credentials: new Proxy(deployments.credentials, {}) },
      { ...deployments, verifyFrontendUnused: new Proxy(deployments.verifyFrontendUnused, {}) },
      { ...release, readBranchSettings: new Proxy(release.readBranchSettings, {}) },
      { ...release, verifyExternalCleanup: new Proxy(release.verifyExternalCleanup, {}) },
      Object.assign(Object.create({ inherited: true }), registry),
      { ...registry, [Symbol("extra")]: true },
      Object.defineProperty({ ...registry }, "hidden", { value: "x" }),
      Object.defineProperty({ ...registry }, "verifyRegistryUnused", getter),
      Object.defineProperty({ ...deployments }, "deploymentJournalAccessToken", getter),
      Object.defineProperty({ ...release }, "approvalReleaseAccessToken", getter),
      // Registry phase must refuse frontend credentials and later-phase or writer fields
      { ...registry, credentials: frontendCredentials(registry.credentials) },
      { ...registry, deploymentJournalAccessToken: deployments.deploymentJournalAccessToken },
      { ...registry, verifyFrontendUnused: deployments.verifyFrontendUnused },
      { ...registry, approvalReleaseAccessToken: release.approvalReleaseAccessToken },
      { ...registry, readBranchSettings: release.readBranchSettings },
      { ...registry, verifyExternalCleanup: release.verifyExternalCleanup },
      { ...registry, authorizeRegistryRemoval: async () => true },
      { ...registry, authorizeRetirement: async () => true },
      // Deployments phase must require frontend credentials and refuse removal or release fields
      { ...deployments, credentials: registry.credentials },
      { ...deployments, vercelRemovalAccessToken: "synthetic-vercel-removal" },
      { ...deployments, authorizeDeploymentRemoval: async () => true },
      { ...deployments, authorizeRegistryRemoval: async () => true },
      { ...deployments, approvalReleaseAccessToken: release.approvalReleaseAccessToken },
      { ...deployments, readBranchSettings: release.readBranchSettings },
      { ...deployments, verifyExternalCleanup: release.verifyExternalCleanup },
      // Release phase must refuse approval retirement token and authorizers
      { ...release, approvalRetirementAccessToken: "synthetic-approval-retirement" },
      { ...release, authorizeApprovalRelease: async () => true },
      { ...release, vercelRemovalAccessToken: "synthetic-vercel-removal" },
      { ...release, authorizeDeploymentRemoval: async () => true },
      // Missing required phase-specific fields
      (() => {
        const copy = { ...registry };
        delete copy.verifyRegistryUnused;
        return copy;
      })(),
      (() => {
        const copy = { ...deployments };
        delete copy.deploymentJournalAccessToken;
        return copy;
      })(),
      (() => {
        const copy = { ...deployments };
        delete copy.verifyFrontendUnused;
        return copy;
      })(),
      (() => {
        const copy = { ...release };
        delete copy.approvalReleaseAccessToken;
        return copy;
      })(),
      (() => {
        const copy = { ...release };
        delete copy.readBranchSettings;
        return copy;
      })(),
      (() => {
        const copy = { ...release };
        delete copy.verifyExternalCleanup;
        return copy;
      })(),
      // Token collisions and malformed tokens
      { ...deployments, deploymentJournalAccessToken: deployments.retirementAccessToken },
      { ...deployments, deploymentJournalAccessToken: deployments.journalAccessToken },
      { ...deployments, deploymentJournalAccessToken: deployments.credentials.GH_TOKEN },
      { ...deployments, deploymentJournalAccessToken: deployments.credentials.VERCEL_CLIENT_SECRET },
      { ...deployments, deploymentJournalAccessToken: "bad token" },
      { ...release, approvalReleaseAccessToken: release.deploymentJournalAccessToken },
      { ...release, approvalReleaseAccessToken: release.retirementAccessToken },
      { ...release, approvalReleaseAccessToken: release.approvalAccessToken },
      { ...release, approvalReleaseAccessToken: release.credentials.VERCEL_CLIENT_ID },
      { ...release, approvalReleaseAccessToken: "" },
      // Mode off / untrusted env
      { ...registry, env: { ...registry.env, WORKSPACE_PREVIEW_MODE: "off" } },
      { ...deployments, env: { ...deployments.env, GITHUB_RUN_ATTEMPT: "2" } },
      { ...release, env: { ...release.env, GITHUB_REF_PROTECTED: "false" } },
    ];

    for (const bad of invalidInputs) {
      const result = await inspectPreviewCleanupStep(bad);
      assert.deepEqual(result, expectedUnknown);
      assertSafeCleanupOutput(result);
    }

    assert.equal(getterCalls, 0);
    assert.deepEqual(primary.calls, []);
    assert.deepEqual(primary.coordinatorCalls, []);
    assert.deepEqual(primary.stopCalls, []);
  });
});

describe("inspectPreviewCleanupStep: wait preservation and alert priority from closed sampling", () => {
  test("preserves queue-draining/build-owned waits without timestamps and prioritizes database-retired-with-work alert", async () => {
    const { primary, queues, suite } = await standaloneQueueRemovalFixture({ merged: true, database: "present" });
    const { registry, deployments } = phaseInputs(primary);
    const firstQueue = primary.queueName(previewQueueTopics[0]);

    // Pending task + database present -> safe wait without closed_at.
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t1` }] });
    primary.clearHistory();
    for (const input of [registry, deployments]) {
      const result = await inspectPreviewCleanupStep(input);
      assert.deepEqual(result, {
        state: "wait",
        reason: "queue-draining",
        merged: true,
        database: "present",
      });
      assertSafeCleanupOutput(result);
    }
    assert.deepEqual(primary.writes, []);

    // Claimed build -> build-owned wait.
    queues.tasks.delete(firstQueue);
    const buildEntry = primary.item.candidate.entry;
    buildEntry.record.owner = {
      run_id: "99999",
      run_attempt: "1",
      workflow_sha: sha("f"),
      head_sha: primary.desired.version.head_sha,
    };
    const buildOwned = await inspectPreviewCleanupStep(registry);
    assert.deepEqual(buildOwned, {
      state: "wait",
      reason: "build-owned",
      merged: true,
      database: "present",
    });
    assertSafeCleanupOutput(buildOwned);

    // Pending task + database absent -> alert wins over build-owned and false callbacks.
    suite.world.branches.delete(primary.approval.neon_branch_id);
    queues.tasks.set(firstQueue, { tasks: [{ name: `${firstQueue}/tasks/t2` }] });
    primary.state.stopped = false;
    for (const input of [
      { ...registry, verifyRegistryUnused: async () => false },
      { ...deployments, verifyFrontendUnused: async () => false },
    ]) {
      const alert = await inspectPreviewCleanupStep(input);
      assert.deepEqual(alert, {
        state: "alert",
        reason: "database-retired-with-work",
      });
      assertSafeCleanupOutput(alert);
    }
    assert.deepEqual(primary.writes, []);
  });
});
