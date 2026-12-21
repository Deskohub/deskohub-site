// Keep decisions about a drain free of raw requests, timestamps and receipts.
// An observed loss of a database with unfinished work always takes precedence.
import { unknown } from "./inventory-evidence.mjs";

export const closureSummary = sample =>
  typeof sample?.merged === "boolean" && (sample.database === "present" || sample.database === "absent")
    ? { merged: sample.merged, database: sample.database }
    : undefined;

export function drainReviewOutcomes(reason) {
  const unverified = () => unknown(reason);
  const safeAlert = sample =>
    sample?.state === "alert" && sample.reason === "database-retired-with-work"
      ? { state: "alert", reason: "database-retired-with-work" }
      : unverified();

  const wait = (sample, expected) => {
    const closure = closureSummary(sample);
    if (!closure || sample.state !== "wait" || !expected.includes(sample.reason)) return unverified();
    return { state: "wait", reason: sample.reason, ...closure };
  };
  return {
    unverified,
    safeAlert,
    safeWait: sample => wait(sample, ["build-owned", "queue-draining"]),
    integrationWait: sample => wait(sample, ["integration-cleanup"]),
  };
}
