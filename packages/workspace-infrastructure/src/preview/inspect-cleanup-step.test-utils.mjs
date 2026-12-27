// Test-only helpers for `inspectPreviewCleanupStep`. Picks only the strict
// phase-scoped reader fields accepted by the read-only cleanup inspector so
// shared fixtures can be reused without passing writer, authorize, removal or
// unrelated phase credentials.
import assert from "node:assert/strict";

import { deliveryStepReaderInput } from "./inspect-delivery-step.test-utils.mjs";

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|br-stub|policy_etag|closed_at|observed_at|before_digest|after_digest|approval_digest|marker_generation|marker_digest|cleanup_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

const frontendCredentialKeys = Object.freeze([
  "GH_TOKEN",
  "NEON_API_KEY",
  "VERCEL_CLIENT_ID",
  "VERCEL_CLIENT_SECRET",
  "VERCEL_INSTALLATION_ID",
]);

const unknownOrAlertKeys = Object.freeze(["reason", "state"]);
const waitKeys = Object.freeze(["database", "merged", "reason", "state"]);
const settledKeys = Object.freeze(["database", "merged", "state"]);
const settledStates = new Set([
  "retire-registry",
  "cloud-removed",
  "retire-deployment",
  "deployments-removed",
  "release-approval",
  "cleanup-verified",
]);

/**
 * Pick only the strict registry-phase reader fields (`phase: "registry"`,
 * delivery reader fields and `verifyRegistryUnused`), never frontend or
 * writer credentials.
 */
export function registryStepReaderInput(source, overrides = {}) {
  return deliveryStepReaderInput(source, {
    phase: "registry",
    verifyRegistryUnused: source.verifyRegistryUnused,
    ...overrides,
  });
}

/**
 * Pick only the strict deployments-phase reader fields (`phase: "deployments"`,
 * provider metadata credentials, `verifyRegistryUnused`,
 * `deploymentJournalAccessToken` and `verifyFrontendUnused`).
 */
export function deploymentStepReaderInput(source, overrides = {}) {
  const credentials = Object.fromEntries(
    frontendCredentialKeys.map((key) => [key, source.credentials[key]])
  );
  return deliveryStepReaderInput(source, {
    phase: "deployments",
    credentials,
    verifyRegistryUnused: source.verifyRegistryUnused,
    deploymentJournalAccessToken: source.deploymentJournalAccessToken,
    verifyFrontendUnused: source.verifyFrontendUnused,
    ...overrides,
  });
}

/**
 * Pick only the strict release-phase reader fields (`phase: "release"`,
 * deployment reader fields, `approvalReleaseAccessToken`, `readBranchSettings`
 * and `verifyExternalCleanup`).
 */
export function releaseStepReaderInput(source, overrides = {}) {
  return deploymentStepReaderInput(source, {
    phase: "release",
    approvalReleaseAccessToken: source.approvalReleaseAccessToken,
    readBranchSettings: source.readBranchSettings,
    verifyExternalCleanup: source.verifyExternalCleanup,
    ...overrides,
  });
}

/** Assert the cleanup advisory output has exact flat safe keys and leaks no internal data. */
export function assertSafeCleanupStepOutput(result) {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
  const expected =
    result.state === "unknown" || result.state === "alert"
      ? unknownOrAlertKeys
      : result.state === "wait"
        ? waitKeys
        : settledStates.has(result.state)
          ? settledKeys
          : null;
  assert.notEqual(expected, null, `unexpected cleanup state: ${result.state}`);
  assert.deepEqual(Object.keys(result).sort(), [...expected]);
}
