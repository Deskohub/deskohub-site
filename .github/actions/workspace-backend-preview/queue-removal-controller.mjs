// A protected, closed-PR dispatch can retire the next queue only. The
// controller keeps worker and database access intact throughout. A provider
// write with a lost answer is never repeated.
import { isDeepStrictEqual } from "node:util";
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeBuildAttempt } from "./build-attempt.mjs";
import { sampleClosedDrain, sampleInterruptedQueue } from "./closure-controller.mjs";
import { publishedScope } from "./completed-rollout.mjs";
import { sameRetiringRecord } from "./retiring-record.mjs";
import { readRemainingStage, liveDrainedStage } from "./retiring-stage.mjs";
import { copyDrainDispatch } from "./drain-controller.mjs";
import { distinctAccessTokens } from "./inventory-evidence.mjs";
import { closureSummary, drainReviewOutcomes } from "./drain-review-outcomes.mjs";
import { closedDrainScope, sameClosedBranch } from "./queue-retirement-controller.mjs";
import {
  afterQueueRemoval, closedDrainTarget,
} from "./queue-retirement-inventory.mjs";
import { readQueueRemoval, writeQueueRemoval } from "./queue-removal-journal.mjs";
import {
  appendedIntent, matchesRemovalHistory, queueJournal, remainingQueues, removalHistory, removalIntent, removalMarker,
} from "./queue-removal-history.mjs";
import { queueReviewInput } from "./preview-review-input.mjs";

const { unverified, safeAlert, safeWait } = drainReviewOutcomes("queue-removal-unverified");
const alertOrUnknown = (snapshot) => snapshot?.state === "alert" ? snapshot : unverified();

const separateJournal = ({approvalAccessToken, receiptAccessToken, sandboxAccessToken, journalAccessToken,changeAccessToken,progressAccessToken}) =>
  ![approvalAccessToken, receiptAccessToken, sandboxAccessToken,changeAccessToken,progressAccessToken].includes(journalAccessToken);

async function verifiedStage(context, snapshot) {
  const scope = await publishedScope(context, closedDrainScope(context, snapshot), snapshot.build);
  const remaining = remainingQueues(snapshot);
  if (!remaining || !scope || !await scope.stillCurrent()) return;
  const history = await removalHistory(context, scope, snapshot, remaining);
  if (!history) return;
  const target = await closedDrainTarget(scope, snapshot.build);
  if (!target) return;
  const stage = await readRemainingStage(scope, target, snapshot, remaining);
  if (!stage || !matchesRemovalHistory(history, target, stage)) return;
  const matches = async () => isDeepStrictEqual(history, await removalHistory(context, scope, snapshot, remaining));
  if (await scope.verify(target.expected, matches)) return { scope, target, stage, remaining, history, snapshot };
}

const permissionFor = ({ scope, remaining, snapshot }, topic = remaining[0]) => Object.freeze({
  ...scope.stopTarget, topic, queue: scope.reader.desired.resources.queues[topic],
  merged: snapshot.closure.merged, closed_at: snapshot.closure.closed_at,
});

// Deleting a queue and finishing an interrupted marker both require fresh
// permission *after* the final provider and journal observations.
async function recheckMarker(context, before, owned, permission, marker, authorize, verify) {
  const { scope, target, stage, snapshot } = before;
  const { verifyPublishersStopped } = context;
  if (!await owned() || await authorize(permission) !== true) return false;
  return await liveDrainedStage(scope, target, stage) &&
    await sameClosedBranch(context, scope, snapshot) && await verify() &&
    isDeepStrictEqual(marker, await removalMarker(scope.reader, permission.topic)) &&
    await authorize(permission) === true &&
    await verifyPublishersStopped(scope.stopTarget) === true &&
    await sameRetiringRecord(scope,target,stage) && await owned();
}

function authorizeMarker(context, before, owned, marker, permission, expected) {
  const { scope, target, snapshot, remaining, history } = before;
  const matches = async () => {
    const current = await removalHistory(context, scope, snapshot, expected ? remaining.slice(1) : remaining);
    return expected ? appendedIntent(history, current, expected) : isDeepStrictEqual(history, current);
  };
  return recheckMarker(context, before, owned, permission, marker, context.authorizeQueueRemoval,
    () => scope.verify(target.expected, matches));
}

// Alchemy has already marked the queue deleting and is holding the stage
// lease. Pin that exact marker before the first and only DELETE.
async function recordIntent(context, before, after, permission, owned) {
  const { scope, remaining } = before;
  const marker = await removalMarker(scope.reader, remaining[0]);
  if (!marker) return;
  const entry = removalIntent(before, marker, after);
  const source = queueJournal(context, scope, remaining[0]);
  const check = (expected) => authorizeMarker(context, before, owned, marker, permission, expected);
  const result = await writeQueueRemoval({ ...source, entry, authorize: () => check() });
  if (result.state !== "created") return;
  const stored = await readQueueRemoval(source);
  if (stored?.generation === result.generation && isDeepStrictEqual(entry, stored.entry) && await check(stored)) {
    return { stored, recheck: () => check(stored) };
  }
}

async function confirm(context, before, after, stored) {
  const snapshot = await sampleClosedDrain(context);
  if (snapshot.state !== "planned") return alertOrUnknown(snapshot);
  const expected = structuredClone(before.snapshot);
  const [topic] = before.remaining;
  expected.queues[topic] = { state: "absent" };
  if (!isDeepStrictEqual(snapshot, expected)) return unverified();
  const current = await verifiedStage(context, snapshot);
  if (!current || !isDeepStrictEqual(after, current.stage) ||
      !appendedIntent(before.history, current.history, stored)) return unverified();
  const final = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, final)) return alertOrUnknown(final);
  return await current.scope.stillCurrent() ? { state: "queue-removed", topic } : unverified();
}

export async function removeNextQueue(input, apply) {
  try {
    const { journalAccessToken, authorizeQueueRemoval } = input;
    const context = { ...copyDrainDispatch(input), journalAccessToken, authorizeQueueRemoval };
    const snapshot = await sampleClosedDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    if (typeof authorizeQueueRemoval !== "function" || !separateJournal(context)) return unverified();
    const before = await verifiedStage(context, snapshot);
    if (!before) return unverified();
    const { remaining, stage, scope, target } = before;
    const [topic] = remaining;
    const permission = topic && permissionFor(before);
    if (permission && await authorizeQueueRemoval(permission) !== true) return unverified();
    const fresh = await sampleClosedDrain(context);
    if (!isDeepStrictEqual(fresh, snapshot)) return alertOrUnknown(fresh);
    const again = await verifiedStage(context, fresh);
    if (!again || !isDeepStrictEqual(again.stage, stage) || !isDeepStrictEqual(again.history, before.history)) return unverified();
    if (!topic) return { state: "queues-removed" };
    const after = afterQueueRemoval(stage, topic);
    if (!after) return unverified();
    let started = false;
    let recorded;
    const authorize = async (owned) => {
      if (started) return false;
      started = true;
      if (!await owned()) return false;
      recorded = await recordIntent(context, before, after, permission, owned);
      return !!recorded;
    };
    const result = await apply({
      bindings: target.bindings, generations: stage.generations, remaining, request: context.request,
      accessToken: scope.reader.accessToken, policyEtag: stage.progress[topic].etag, authorize,
      recheck: () => recorded?.recheck(), ...(scope.publication ? {updated:true}:{}),
    });
    if (!recorded || !isDeepStrictEqual(result?.generations, after.generations)) {
      return alertOrUnknown(await sampleClosedDrain(context));
    }
    return await confirm(context, before, after, recorded.stored);
  } catch {
    return unverified();
  }
}

// Recover only a completed external delete in a separately approved run.
// This path cannot send a provider mutation or create a new intent. Its
// sole change to resource state is to forget the original deleting marker.
// Verify the old run at its own commit. A later protected main commit
// can inspect this format without dispatching the old workflow again.
const previousRunFinished = async (context, sample) => {
  const { marker, claim } = sample.snapshot;
  const entry = sample.history.removed.at(-1)?.entry;
  if (!entry || entry.topic !== marker.topic || entry.marker_generation !== marker.generation ||
      entry.marker_digest !== marker.digest || claim.run_id === entry.run_id) return false;
  const previous = {
    ...claim, run_id: entry.run_id, run_attempt: entry.run_attempt, workflow_sha: entry.controller_sha,
  };
  return await observeBuildAttempt({
    claim: previous, githubToken: context.credentials.GH_TOKEN, request: context.request,
  }) === "completed";
};

function markerStillOwned(context, before, permission, owned) {
  const { scope, target, remaining, history, snapshot } = before;
  const { generation, digest } = snapshot.marker;
  const matches = async () => isDeepStrictEqual(history, await removalHistory(context, scope, snapshot, remaining));
  return recheckMarker(context, before, owned, permission, { generation, digest }, context.authorizeMarkerCleanup,
    async () => await previousRunFinished(context, before) && await scope.verify(target.expected, matches));
}

async function confirmMarker(context, before) {
  const { marker, ...expected } = before.snapshot;
  const current = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(expected, current)) return alertOrUnknown(current);
  const after = await verifiedStage(context, current);
  if (!after || !isDeepStrictEqual(before.history, after.history) ||
      !isDeepStrictEqual(before.stage, after.stage)) return unverified();
  const last = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(current, last)) return alertOrUnknown(last);
  return await after.scope.stillCurrent() ? { state: "queue-marker-removed", topic: marker.topic } : unverified();
}

export async function finishQueueMarker(input, finish) {
  try {
    const { journalAccessToken, authorizeMarkerCleanup } = input;
    const context = { ...copyDrainDispatch(input), journalAccessToken, authorizeMarkerCleanup };
    if (!separateJournal(context)) return alertOrUnknown(await sampleClosedDrain(context));
    const snapshot = await sampleInterruptedQueue(context);
    if (snapshot.state !== "planned") return snapshot;
    if (typeof authorizeMarkerCleanup !== "function") return unverified();
    const before = await verifiedStage(context, snapshot);
    if (!before || !await previousRunFinished(context, before)) return unverified();
    const { marker } = snapshot;
    const permission = Object.freeze({
      ...permissionFor(before, marker.topic), marker_generation: marker.generation,
      marker_digest: marker.digest, original_run_id: before.history.removed.at(-1).entry.run_id,
    });
    if (await authorizeMarkerCleanup(permission) !== true) return unverified();
    const fresh = await sampleInterruptedQueue(context);
    if (!isDeepStrictEqual(fresh, snapshot)) return alertOrUnknown(fresh);
    const again = await verifiedStage(context, fresh);
    if (!again || !await previousRunFinished(context, again) || !isDeepStrictEqual(again.stage, before.stage) ||
        !isDeepStrictEqual(again.history, before.history)) return unverified();
    const { stage, scope, remaining } = before;
    let attempted = false;
    let approved = false;
    const authorize = async (owned) => {
      if (attempted) return false;
      attempted = true;
      approved = await markerStillOwned(context, before, permission, owned);
      return approved;
    };
    // A previous decision cannot span the second read of every survivor.
    let confirmed = false;
    const recheck = async (owned) => {
      if (!approved || confirmed) return false;
      approved = false;
      confirmed = await markerStillOwned(context, before, permission, owned);
      return confirmed;
    };
    const result = await finish({
      prNumber: Number(scope.reader.desired.resources.pr_number),
      accessToken: scope.reader.accessToken, request: context.request,
      generations: stage.generations, remaining: [marker.topic, ...remaining],
      markerGeneration: marker.generation, markerDigest: marker.digest, authorize, recheck, ...(scope.publication ? {updated:true}:{}),
    });
    if (!confirmed || !isDeepStrictEqual(result?.generations, stage.generations)) {
      return alertOrUnknown(await sampleClosedDrain(context));
    }
    return await confirmMarker(context, before);
  } catch {
    return unverified();
  }
}

const sameVerified = (first, second) =>
  !!first &&
  !!second &&
  isDeepStrictEqual(first.remaining, second.remaining) &&
  isDeepStrictEqual(first.stage, second.stage) &&
  isDeepStrictEqual(first.history, second.history) &&
  isDeepStrictEqual(first.target, second.target) &&
  isDeepStrictEqual(first.scope.publication, second.scope.publication) &&
  isDeepStrictEqual(first.scope.installation, second.scope.installation) &&
  isDeepStrictEqual(first.scope.stopTarget, second.scope.stopTarget) &&
  isDeepStrictEqual(first.snapshot, second.snapshot);

const advisoryOutcome = (verified, interrupted) => {
  const closure = closureSummary(verified.snapshot.closure);
  if (!closure) return unverified();
  const { merged, database } = closure;
  if (interrupted) {
    const topic = verified.snapshot.marker?.topic;
    if (
      typeof topic !== "string" ||
      !previewQueueTopics.includes(topic) ||
      verified.snapshot.queues?.[topic]?.state !== "absent"
    ) {
      return unverified();
    }
    return { state: "finish-queue-marker", topic, merged, database };
  }
  const [topic] = verified.remaining;
  if (topic !== undefined) {
    if (typeof topic !== "string" || !previewQueueTopics.includes(topic)) return unverified();
    return { state: "remove-next-queue", topic, merged, database };
  }
  if (
    verified.history.removed.length !== previewQueueTopics.length ||
    !previewQueueTopics.every((name) => verified.snapshot.queues?.[name]?.state === "absent")
  ) {
    return unverified();
  }
  return { state: "review-delivery", merged, database };
};

// Read-only advisory check for a protected operator. Never writes, retries or
// grants authority, and never accepts write/authorize callbacks or returns
// handoff or provider data.
export async function inspectQueueRemoval(input) {
  try {
    const context = queueReviewInput(input);
    if (!context) return unverified();
    let interrupted = false;
    let sample = sampleClosedDrain;
    let snapshot = await sample(context);
    if (snapshot.state === "unknown" && snapshot.reason === "queues-unverified") {
      interrupted = true;
      sample = sampleInterruptedQueue;
      snapshot = await sample(context);
    }
    if (snapshot.state === "alert") return safeAlert(snapshot);
    if (snapshot.state === "wait") return safeWait(snapshot);
    if (snapshot.state !== "planned" || snapshot.plan?.remove?.length !== 0) return unverified();
    const verify = async (current) => {
      const verified = await verifiedStage(context, current);
      if (!verified) return;
      if (interrupted && !(await previousRunFinished(context, verified))) return;
      return verified;
    };
    const before = await verify(snapshot);
    const middle = await sample(context);
    if (!before || !isDeepStrictEqual(snapshot, middle)) return safeAlert(middle);
    const again = await verify(middle);
    const after = await sample(context);
    if (!sameVerified(before, again) || !isDeepStrictEqual(snapshot, after)) return safeAlert(after);
    if (
      !(await again.scope.stillCurrent()) ||
      (interrupted && !(await previousRunFinished(context, again)))
    ) {
      return safeAlert(await sample(context));
    }
    return advisoryOutcome(again, interrupted);
  } catch {
    return unverified();
  }
}
