// Keep decisions about a drain free of raw requests, timestamps and receipts.
// An observed loss of a database with unfinished work always takes precedence.
import { isDeepStrictEqual } from "node:util";
import { unknown } from "./inventory-evidence.mjs";

export const closureSummary = sample =>
  typeof sample?.merged === "boolean" && (sample.database === "present" || sample.database === "absent")
    ? { merged: sample.merged, database: sample.database }
    : undefined;

export const strandedWorkAlert = sample =>
  sample?.state === "alert" && sample.reason === "database-retired-with-work"
    ? { state: "alert", reason: "database-retired-with-work" }
    : undefined;

export function drainReviewOutcomes(reason) {
  const unverified = () => unknown(reason);
  const safeAlert = sample => strandedWorkAlert(sample) ?? unverified();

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

// Compare two observations of the same closed preview. Even when a review
// fails, sample the drain again so a newly stranded task still raises an alert.
// Closed reviews must recheck the cleanup journals after the last queue read.
// While the PR is open, admission and drain review finish with a queue read
// so work arriving during the final stage or publisher check is visible.
export async function confirmDrainReview(snapshot, before, { sample, verify, matches, current }) {
  const middle = await sample();
  if (!before || !isDeepStrictEqual(snapshot, middle)) return { failed: middle };
  const again = await verify(middle);
  const after = await sample();
  if (!again || !matches(before, again) || !isDeepStrictEqual(snapshot, after)) {
    return { failed: after };
  }
  if (!(await current(again))) return { failed: await sample() };
  return { verified: again };
}
