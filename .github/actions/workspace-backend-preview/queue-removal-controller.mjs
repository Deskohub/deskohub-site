// A protected, closed-PR dispatch can retire the next queue only. The
// controller keeps worker and database access intact throughout. A provider
// write with a lost answer is never repeated.
import { isDeepStrictEqual } from "node:util";
import { sampleClosedDrain } from "./closure-controller.mjs";
import { observeApprovedPreviewBranch } from "./discover-neon.mjs";
import { copyDrainDispatch } from "./drain-controller.mjs";
import { unknown } from "./inventory-evidence.mjs";
import { closedDrainScope } from "./queue-retirement-controller.mjs";
import {
  afterQueueRemoval, closedDrainTarget, livePostDrainStage, readPostDrainStage,
} from "./queue-retirement-inventory.mjs";
import { readQueueRemoval, writeQueueRemoval } from "./queue-removal-journal.mjs";
import {
  appendedIntent, matchesRemovalHistory, queueJournal, remainingQueues, removalHistory, removalIntent, removalMarker,
} from "./queue-removal-history.mjs";

const unverified = () => unknown("queue-removal-unverified");
const alertOrUnknown = (snapshot) => snapshot?.state === "alert" ? snapshot : unverified();

const sameBranch = async (context, scope, snapshot) =>
  await observeApprovedPreviewBranch({
    desired: scope.reader.desired, projectId: context.neonProjectId, branchId: scope.approval.neon_branch_id,
    accessToken: context.credentials.NEON_API_KEY, request: context.request,
  }) === snapshot.closure.database;

async function verifiedStage(context, snapshot) {
  const scope = closedDrainScope(context, snapshot);
  const remaining = remainingQueues(snapshot);
  if (!remaining || !scope || !await scope.stillCurrent()) return;
  const history = await removalHistory(context, scope, snapshot, remaining);
  if (!history) return;
  const target = await closedDrainTarget(scope, snapshot.build);
  if (!target) return;
  const stage = await readPostDrainStage(scope.reader, target, snapshot, remaining);
  if (!stage || !matchesRemovalHistory(history, target, stage)) return;
  const matches = async () => isDeepStrictEqual(history, await removalHistory(context, scope, snapshot, remaining));
  if (await scope.verify(target.expected, matches)) return { scope, target, stage, remaining, history, snapshot };
}

const permissionFor = ({ scope, remaining, snapshot }) => Object.freeze({
  ...scope.stopTarget, topic: remaining[0], queue: scope.reader.desired.resources.queues[remaining[0]],
  merged: snapshot.closure.merged, closed_at: snapshot.closure.closed_at,
});

async function authorizeMarker(context, before, owned, marker, permission, expected) {
  const { scope, target, stage, snapshot, remaining, history } = before;
  const { authorizeQueueRemoval, verifyPublishersStopped } = context;
  if (!await owned() || await authorizeQueueRemoval(permission) !== true) return false;
  const matches = async () => {
    const current = await removalHistory(context, scope, snapshot, expected ? remaining.slice(1) : remaining);
    return expected ? appendedIntent(history, current, expected) : isDeepStrictEqual(history, current);
  };
  return await livePostDrainStage(scope.reader, target, stage) &&
    await sameBranch(context, scope, snapshot) && await scope.verify(target.expected, matches) &&
    isDeepStrictEqual(marker, await removalMarker(scope.reader, remaining[0])) &&
    // The policy, journal and dispatch checks can outlive either decision.
    await authorizeQueueRemoval(permission) === true &&
    await verifyPublishersStopped(scope.stopTarget) === true && await owned();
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
    const { approvalAccessToken, receiptAccessToken, sandboxAccessToken } = context;
    if (typeof authorizeQueueRemoval !== "function" ||
        [approvalAccessToken, receiptAccessToken, sandboxAccessToken].includes(journalAccessToken)) return unverified();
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
      recheck: () => recorded?.recheck(),
    });
    if (!recorded || !isDeepStrictEqual(result?.generations, after.generations)) {
      return alertOrUnknown(await sampleClosedDrain(context));
    }
    return await confirm(context, before, after, recorded.stored);
  } catch {
    return unverified();
  }
}
