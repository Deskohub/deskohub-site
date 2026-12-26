// One closed-PR dispatch can retire only the next delivery step. A separate
// proof is required before and after the provider mutation. Incomplete
// progress blocks a new dispatch, even if a resource is now missing.
import { isDeepStrictEqual } from "node:util";
import { previewDeliveryStep, previewServiceLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { publishedScope } from "./completed-rollout.mjs";
import { sampleClosedDrain } from "./closure-controller.mjs";
import {
  deliveryPolicy, deliveryTarget, expectedDelivery,
} from "./delivery-inventory.mjs";
import { expectedRecordDelivery, liveRetiringDelivery, readRetiringDelivery, recordDeliveryStep, recordMarkers } from "./delivery-record.mjs";
import { bindingReaders, separateRecordReader } from "./publication-readers.mjs";
import { copyDrainDispatch, drainIdentity } from "./drain-controller.mjs";
import { distinctAccessTokens, evidenceDigest, unknown } from "./inventory-evidence.mjs";
import { deletingRow, remainingQueues, removalHistory } from "./queue-removal-history.mjs";
import { closedDrainScope, sameClosedBranch } from "./queue-retirement-controller.mjs";
import { installedRetirementProgress, retirementCompletion, retirementIntent, retirementProgress } from "./retirement-history.mjs";
import { readRetirementRecord, writeRetirementRecord } from "./retirement-journal.mjs";
import { imageRepositoryStepId } from "./retirement-record.mjs";
import { readChangedPreviewService, readDrainedPreviewService } from "./service-deletion.mjs";

const unverified = () => unknown("delivery-unverified");
const alertOrUnknown = (sample) => sample?.state === "alert" ? sample : unverified();

// The approval-release reader also reconstructs this chain after both
// stacks are gone. Never infer the path from an absent secret.
const historyReader = (context) =>
  Object.hasOwn(context, "bindingJournalToken") ? installedRetirementProgress : retirementProgress;

export async function sameHistory({ context, scope, snapshot, source, queues, progress }, pending) {
  return isDeepStrictEqual(queues, await removalHistory(context, scope, snapshot, [])) &&
    isDeepStrictEqual(progress, await historyReader(context)(source, snapshot, queues, pending));
}

// The delivery writer must not double as an approval, queue journal,
// receipt or sandbox reader. Keep all earlier evidence read-only.
export function separateRetirementAccess(context, ...additional) {
  const { changeAccessToken, progressAccessToken } = context;
  const history = changeAccessToken === undefined && progressAccessToken === undefined
    ? [] : [changeAccessToken, progressAccessToken];
  return separateRecordReader(context) && distinctAccessTokens([
    context.retirementAccessToken, context.journalAccessToken, context.receiptAccessToken,
    context.approvalAccessToken, context.sandboxAccessToken, ...history, ...Object.values(bindingReaders(context)), ...additional,
  ]);
}

export async function verifiedRetirementHistory(context, snapshot) {
  if (!separateRetirementAccess(context)) return;
  const scope = await publishedScope(context,closedDrainScope(context,snapshot),snapshot.build);
  if (!scope || remainingQueues(snapshot)?.length !== 0 || !await scope.stillCurrent()) return;
  return readRetirementHistory(context, scope, snapshot);
}

export async function readRetirementHistory(context, scope, snapshot) {
  const queues = await removalHistory(context, scope, snapshot, []);
  if (!queues) return;
  const source = { desired: scope.reader.desired, accessToken: context.retirementAccessToken, request: context.request };
  const progress = await historyReader(context)(source, snapshot, queues);
  if (progress) return {context, scope, snapshot, source, queues, progress};
}

export async function verifiedDelivery(context, snapshot) {
  const history = await verifiedRetirementHistory(context, snapshot);
  if (!history?.progress.next) return;
  const {scope,queues,progress}=history;
  const target = await deliveryTarget(scope, snapshot.build, progress);
  if (!target) return;
  const stage = await readRetiringDelivery(history, target);
  if (!stage) return;
  const identity = drainIdentity(target, stage);
  if (identity.evidence_digest !== progress.previous.digest ||
      identity.approval_digest !== queues.stored.receipt.approval_digest ||
      identity.build_generation !== queues.stored.receipt.build_generation) return;
  const before = { ...history, target, stage };
  if (await scope.verify(target.expected, () => sameHistory(before))) return before;
}

const permissionFor = ({ scope, progress, snapshot }) => Object.freeze({
  ...scope.stopTarget, step: progress.next, before_digest: progress.previous.digest,
  merged: snapshot.closure.merged, closed_at: snapshot.closure.closed_at,
});

const allowed = async ({ context: { authorizeRetirement } }, permission) =>
  await authorizeRetirement(permission) === true;

const stillAllowed = async (before, permission) => {
  const { verifyPublishersStopped } = before.context;
  return await allowed(before, permission) &&
    await verifyPublishersStopped(before.scope.stopTarget) === true;
};

async function markers(before, step) {
  if (step.kind === "record") return recordMarkers(before, step);
  const { scope, stage } = before;
  const entries = await Promise.all(step.rows.map(async ({ logicalId }) => {
    const marker = await deletingRow(scope.reader, logicalId);
    if (!marker || marker.generation === stage.generations[logicalId]) return;
    return [logicalId, marker];
  }));
  if (entries.every(Boolean)) return Object.fromEntries(entries);
}

// Permission applies to exactly these markers while the deploy lease is
// held. Check the original history before recording, then require our sole
// intent before allowing the provider request.
async function recordIntent(before, step, permission, owned) {
  const { context, scope, target, snapshot, source } = before;
  if (!await owned()) return;
  const marked = await markers(before, step);
  if (!marked) return;
  const unchangedMarkers = async () => isDeepStrictEqual(marked, await markers(before, step));
  const check = async (stored) =>
    await allowed(before, permission) &&
    await liveRetiringDelivery(before, step) &&
    await sameClosedBranch(context, scope, snapshot) &&
    await scope.verify(target.expected, () => sameHistory(before, stored)) &&
    await unchangedMarkers() && await stillAllowed(before, permission) &&
    // Neither decision pins the installation. Re-observe the deleting
    // rows, live policy and installed version before the store's final check.
    (!scope.installation || (await unchangedMarkers() && await liveRetiringDelivery(before, step))) &&
    await owned();
  const entry = retirementIntent(before, evidenceDigest(marked));
  const destination = { ...source, stepId: step.id, phase: "intent" };
  const result = await writeRetirementRecord({ ...destination, entry, authorize: () => check() });
  if (result.state !== "created") return;
  const stored = await readRetirementRecord(destination);
  if (stored?.generation === result.generation && isDeepStrictEqual(stored.entry, entry) && await check(stored)) {
    return { stored, recheck: () => check(stored) };
  }
}

async function leafIdentity({ scope, stage, target }, step) {
  if (step.kind === "secret") {
    const secret = stage.foundation[step.target];
    const version = step.target === "database" ? target.created : stage.foundation.settingsVersion;
    if (secret && version) return { identity: secret.etag, secret, version };
    return;
  }
  if (step.kind === "account") return { identity: stage.foundation.accounts[step.target].uniqueId };
  if (step.kind === "service") {
    const reader = { ...scope.reader, role: step.target };
    const service = scope.publication
      ? await readChangedPreviewService({...reader,history:scope.publication.history})
      : await readDrainedPreviewService(reader);
    if (scope.publication && (!service || service.etag !== stage.pins[step.target].etag ||
        service.createTime !== stage.pins[step.target].createTime)) return;
    if (!service || service.uid !== stage.services.identities[previewServiceLogicalIds[step.target]] ||
        service.policyEtag !== deliveryPolicy(stage, step) || service.commitSha !== target.expected.rollout.head_sha ||
        service.imageDigest !== target.expected.rollout.image_digest ||
        service.deploymentId !== target.expected.rollout.deployment_id ||
        service.branchId !== target.expected.rollout.database_branch_id ||
        service.databaseEndpoint !== target.expected.writerEndpoint ||
        service.callbackOriginDigest !== (step.target === "tasks-worker" ? target.expected.callbackOriginDigest : null)) return;
    return { identity: service.uid, service };
  }
}

async function applyStep(before, step, permission, apply) {
  const { stage, scope, target } = before;
  const record = step.kind === "record";
  const evidence = record || step.kind === "grant" ? {} : await leafIdentity(before, step);
  if (!evidence) return;
  let started = false;
  let recorded;
  const authorize = async (owned) => {
    if (started) return false;
    started = true;
    recorded = await recordIntent(before, step, permission, owned);
    return !!recorded;
  };
  const common = { ...scope.reader, step, authorize, recheck: () => recorded?.recheck() };
  const result = record
    ? await apply({ ...common, record: stage.record })
    : await apply({
        ...common, ...evidence, bindings: target.bindings, generations: stage.generations,
        policyEtag: deliveryPolicy(stage, step),
        ...(scope.publication ? {history:scope.publication.history} : {}),
      });
  const project = record ? expectedRecordDelivery : expectedDelivery;
  const after = recorded && project(stage, result, step);
  if (after) return { after, intent: recorded.stored };
}

async function confirmStep(before, step, permission, { after, intent }) {
  const { context, scope, snapshot, source, target } = before;
  const projected = step.id === "database-secret" ? { ...target, created: undefined } : target;
  const digest = drainIdentity(projected, after).evidence_digest;
  const confirmed = async () => {
    const current = await sampleClosedDrain(context);
    return isDeepStrictEqual(snapshot, current) &&
      isDeepStrictEqual(after, await readRetiringDelivery(before, projected, true)) &&
      await scope.verify(target.expected, () => sameHistory(before, intent));
  };
  if (!await confirmed()) return;
  const entry = retirementCompletion(intent, digest);
  const destination = { ...source, stepId: step.id, phase: "completion" };
  const recorded = await writeRetirementRecord({
    ...destination, entry,
    authorize: async () => await allowed(before, permission) && await confirmed() && await stillAllowed(before, permission),
  });
  if (recorded.state !== "created") return;
  const fresh = await sampleClosedDrain(context);
  if (!isDeepStrictEqual(snapshot, fresh)) return;
  const current = await verifiedDelivery(context, fresh);
  const last = current?.progress.completed.at(-1);
  if (last?.completion.generation !== recorded.generation || !isDeepStrictEqual(last.completion.entry, entry) ||
      !isDeepStrictEqual(last.intent, intent) || !isDeepStrictEqual(current.stage, after) ||
      !isDeepStrictEqual(current.queues, before.queues) ||
      !isDeepStrictEqual(current.progress.completed.slice(0,-1), before.progress.completed)) return;
  return { state: "delivery-retired", step: step.id };
}

export async function retireDelivery(input, apply) {
  try {
    const { journalAccessToken, retirementAccessToken, authorizeRetirement } = input;
    const context = { ...copyDrainDispatch(input), journalAccessToken, retirementAccessToken, authorizeRetirement };
    if (!separateRetirementAccess(context)) return unverified();
    const snapshot = await sampleClosedDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    if (typeof authorizeRetirement !== "function") return unverified();
    const before = await verifiedDelivery(context, snapshot);
    if (!before) return unverified();
    const step = previewDeliveryStep(before.progress.next) ?? recordDeliveryStep(before);
    const permission = permissionFor(before);
    if (step && !await allowed(before, permission)) return unverified();
    const fresh = await sampleClosedDrain(context);
    if (!isDeepStrictEqual(snapshot, fresh)) return alertOrUnknown(fresh);
    const again = await verifiedDelivery(context, fresh);
    if (!again || !isDeepStrictEqual(again.stage, before.stage) || !isDeepStrictEqual(again.target, before.target) ||
        !isDeepStrictEqual(again.queues, before.queues) || !isDeepStrictEqual(again.progress, before.progress)) return unverified();
    if (before.progress.next === imageRepositoryStepId) return { state: "delivery-removed" };
    const result = await applyStep(before, step, permission, apply);
    const completed = result && await confirmStep(before, step, permission, result);
    return completed ?? alertOrUnknown(await sampleClosedDrain(context));
  } catch {
    return unverified();
  }
}
