// Test-only helpers for `inspectPreviewDeliveryStep`. Picks only the strict
// reader fields accepted by the read-only delivery-step inspector so shared
// fixtures can be reused without passing writer, authorize or record-retirement
// credentials.
import assert from "node:assert/strict";

import { closureReaderInput } from "./preview-review.test-utils.mjs";

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|br-stub|policy_etag|closed_at|observed_at|before_digest|after_digest|approval_digest|marker_generation|marker_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

const unknownOrAlertKeys = Object.freeze(["reason", "state"]);
const waitKeys = Object.freeze(["database", "merged", "reason", "state"]);
const reviewRegistryKeys = Object.freeze(["database", "merged", "state"]);
const nextStepKeys = Object.freeze(["database", "merged", "state", "step"]);

/**
 * Pick only the strict reader fields `inspectPreviewDeliveryStep` accepts
 * (plus `changeAccessToken`/`progressAccessToken` and `bindingJournalToken`
 * when present on `source`), cloning `env` and only the GitHub/Neon
 * credentials so tests never mutate shared fixtures or pass writers.
 */
export function deliveryStepReaderInput(source, overrides = {}) {
  const picked = {
    journalAccessToken: source.journalAccessToken,
    retirementAccessToken: source.retirementAccessToken,
    verifyPublishersStopped: source.verifyPublishersStopped,
  };
  if (Object.hasOwn(source, "changeAccessToken")) {
    picked.changeAccessToken = source.changeAccessToken;
  }
  if (Object.hasOwn(source, "progressAccessToken")) {
    picked.progressAccessToken = source.progressAccessToken;
  }
  if (Object.hasOwn(source, "bindingJournalToken")) {
    picked.bindingJournalToken = source.bindingJournalToken;
  }
  return closureReaderInput(source, { ...picked, ...overrides });
}

/** Assert the advisory output has exact flat keys and leaks no authorities, ids, digests or timestamps. */
export function assertSafeDeliveryStepOutput(result) {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
  const expected =
    result.state === "unknown" || result.state === "alert"
      ? unknownOrAlertKeys
      : result.state === "wait"
        ? waitKeys
        : result.state === "review-registry"
          ? reviewRegistryKeys
          : nextStepKeys;
  assert.deepEqual(Object.keys(result).sort(), [...expected]);
}
