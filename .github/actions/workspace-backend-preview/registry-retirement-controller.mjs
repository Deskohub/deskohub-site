// The registry is last. Keep the delivery stage and its independently
// journaled absences intact. Only the exact marked registry row may change.
// No inference about Vercel deployments or integration-owned branch removal.
import { isDeepStrictEqual } from "node:util";
import { previewDeliverySteps, previewRegistryLogicalId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readBuildRecord } from "./build-record.mjs";
import { readChangedImages, verifyChangedImages } from "./changed-images.mjs";
import { sampleClosedDrain } from "./closure-controller.mjs";
import { sameHistory, separateRetirementAccess, verifiedDelivery, verifiedRetirementHistory } from "./delivery-controller.mjs";
import { readDeliveryStage } from "./delivery-inventory.mjs";
import { copyDrainDispatch } from "./drain-controller.mjs";
import { observePreviewImage } from "./image-inventory.mjs";
import { evidenceDigest, unknown } from "./inventory-evidence.mjs";
import { observeManagedRegistry } from "./managed-registry.mjs";
import { registryMarker } from "./queue-removal-history.mjs";
import { sameClosedBranch } from "./queue-retirement-controller.mjs";
import { approvedRollout } from "./queue-retirement-inventory.mjs";
import { observePreviewImageRepository } from "./registry-policy.mjs";
import { retirementCompletion, retirementIntent } from "./retirement-history.mjs";
import { readRetirementRecord, writeRetirementRecord } from "./retirement-journal.mjs";
import { imageRepositoryStepId as stepId } from "./retirement-record.mjs";
import { observeRunImageReferences } from "./run-image-references.mjs";
import { inspectPreviewSandbox } from "./sandbox-setup.mjs";

const lastStep = previewDeliverySteps.at(-1).id;
const unverified = () => unknown("registry-retirement-unverified");
const alertOrUnknown = (sample) => sample?.state === "alert" ? sample : unverified();
export const copyRegistryDispatch = (input) => ({
  ...copyDrainDispatch(input), journalAccessToken: input.journalAccessToken,
  retirementAccessToken: input.retirementAccessToken,
  authorizeRegistryRemoval: input.authorizeRegistryRemoval, verifyRegistryUnused: input.verifyRegistryUnused,
});

const permissionFor = ({ scope, progress, target, snapshot }) => Object.freeze({
  ...scope.stopTarget, step: stepId, before_digest: progress.previous.digest,
  merged: snapshot.closure.merged, closed_at: snapshot.closure.closed_at,
  image_digest: target.expected.rollout.image_digest,
  ...(scope.publication ? {
    publication_digest: scope.publication.digest,
    image_digests: Object.freeze([...new Set([
      ...scope.publication.history.map(head => head.image_digest), scope.publication.image,
    ])]),
  } : {}),
});

// Reconstruct every approved tag from the immutable handoffs. Even when
// two commits produced the same digest, keep both names in the scan.
const imageTags = ({reader, publication}, imageDigest) => publication
  ? readChangedImages({ desired: reader.desired, history: publication.history, imageDigest })?.expected
  : [{ tag: reader.desired.version.image_tag, digest: imageDigest }];

async function noRunReferences(scope, imageDigest) {
  const tags = imageTags(scope, imageDigest);
  return !!tags && (await observeRunImageReferences({ ...scope.reader, tags })) === "absent";
}

async function verifiedImages(scope, imageDigest) {
  const image = await observePreviewImage(scope.reader);
  if (image.state !== "present" || image.value.digest !== imageDigest) return false;
  const { publication } = scope;
  if (!publication) return true;
  return publication.image === imageDigest &&
    await verifyChangedImages({ ...scope.reader, history: publication.history, imageDigest }) &&
    await noRunReferences(scope, imageDigest);
}

const unused = async ({ verifyRegistryUnused }, permission) => await verifyRegistryUnused(permission) === true;
const allowed = async (context, permission) => {
  const { authorizeRegistryRemoval } = context;
  return await authorizeRegistryRemoval(permission) === true && await unused(context, permission);
};

const stillAllowed = async ({ context, scope }, permission) => {
  const { verifyPublishersStopped } = context;
  return await allowed(context, permission) && await verifyPublishersStopped(scope.stopTarget) === true;
};

const completeDelivery = async (before) => {
  const { scope, context, target, snapshot } = before;
  const { reader } = scope;
  const [delivery, setup, record, branch] = await Promise.all([
    readDeliveryStage(reader, target, lastStep, scope.publication),
    inspectPreviewSandbox({ request: reader.request, accessToken: reader.accessToken }),
    readBuildRecord({ ...reader, workflowId: context.workflowId }),
    sameClosedBranch(context, scope, snapshot),
  ]);
  return delivery && isDeepStrictEqual(delivery.generations, {}) && branch &&
    isDeepStrictEqual(snapshot.build, record) && setup.state === "verified" && await scope.stillCurrent();
};

const candidate = async (context, snapshot) => {
  const before = await verifiedDelivery(context, snapshot);
  if (before?.progress.next === stepId && before.progress.afterStep === lastStep &&
      isDeepStrictEqual(before.stage.generations, {}) &&
      (!before.scope.publication || await noRunReferences(before.scope, before.scope.publication.image))) return before;
};

export async function verifiedRegistryCandidate(context, snapshot) {
  if (typeof context.verifyRegistryUnused !== "function") return;
  const before = await candidate(context, snapshot);
  if (!before) return;
  const permission = permissionFor(before);
  if (await unused(context, permission)) return { ...before, permission };
}

async function recordIntent(before, permission, owned) {
  const { context, source, scope, target } = before;
  if (!await owned()) return;
  const marker = await registryMarker(scope.reader);
  if (!marker || marker.generation === target.expected.repository.generation) return;
  const confirmed = async (pending) => {
    if (!await allowed(context, permission)) return false;
    const [image, repository, delivery, history] = await Promise.all([
      verifiedImages(scope, permission.image_digest), observePreviewImageRepository(scope.reader),
      completeDelivery(before), sameHistory(before, pending),
    ]);
    return image && repository.state === "present" && repository.value.created === target.expected.repository.created &&
      delivery && history && isDeepStrictEqual(marker, await registryMarker(scope.reader)) &&
      await stillAllowed(before, permission) && await owned();
  };
  const entry = retirementIntent(before, evidenceDigest({ [previewRegistryLogicalId]: marker }));
  const destination = { ...source, stepId, phase: "intent" };
  const result = await writeRetirementRecord({ ...destination, entry, authorize: () => confirmed() });
  if (result.state !== "created") return;
  const stored = await readRetirementRecord(destination);
  if (stored?.generation === result.generation && isDeepStrictEqual(entry, stored.entry) && await confirmed(stored)) {
    return { stored, recheck: () => confirmed(stored) };
  }
}

// Service rows no longer exist. The final confirmation must still bind the
// exact chain of updates and publications, including their generations.
const removedDigest = (intent, { publication }) => evidenceDigest({
  state: "cloud-removed", intent, ...(publication ? { publication: publication.digest } : {}),
});
async function confirmedGone(before, permission, pending, sample = sampleClosedDrain) {
  const { context, scope, snapshot } = before;
  const reader = scope.reader;
  const absent = async () => (await observeManagedRegistry(reader)).state === "absent";
  return await unused(context, permission) && await absent() &&
    await completeDelivery(before) && await sameHistory(before, pending) &&
    await noRunReferences(scope, permission.image_digest) &&
    await absent() && isDeepStrictEqual(snapshot, await sample(context)) && await scope.stillCurrent();
}

// The terminal digest commits to the complete intent, including its link
// to the pre-delete evidence. Reconstruct the surviving checks from that
// immutable chain without contacting the retired registry for a manifest.
export async function verifiedCloudRemoval(context, snapshot) {
  const history = await verifiedRetirementHistory(context, snapshot);
  if (history && await verifyRemovedAssets(history, sampleClosedDrain)) return history;
}

export async function verifyRemovedAssets(history, sample) {
  const { snapshot } = history;
  if (history.progress.afterStep !== stepId || history.progress.next !== undefined) return;
  const { scope, progress } = history;
  const { intent, completion } = progress.completed.at(-1);
  if (completion.entry.after_digest !== removedDigest(intent, scope) ||
      (scope.publication && (scope.publication.image !== intent.entry.image_digest ||
        scope.publication.writer !== intent.entry.writer_endpoint ||
        scope.publication.callbackOriginDigest !== intent.entry.callback_origin_digest)) ||
      intent.entry.approval_digest !== evidenceDigest(scope.approval)) return;
  const rollout = approvedRollout(scope.reader.desired, snapshot.build, scope.approval, intent.entry.image_digest);
  const target = { expected: { rollout, writerEndpoint: intent.entry.writer_endpoint,
    callbackOriginDigest: intent.entry.callback_origin_digest } };
  const before = { ...history, target };
  const permission = Object.freeze({ ...permissionFor(before), before_digest: intent.entry.before_digest });
  return confirmedGone(before, permission, undefined, sample);
}

async function confirmRemoval(before, permission, intent) {
  const { context, snapshot, source } = before;
  if (!await confirmedGone(before, permission, intent)) return;
  const entry = retirementCompletion(intent, removedDigest(intent, before.scope));
  const result = await writeRetirementRecord({
    ...source, stepId, phase: "completion", entry,
    authorize: async () => await allowed(context, permission) && await confirmedGone(before, permission, intent) &&
      await stillAllowed(before, permission),
  });
  if (result.state !== "created") return;
  const confirmed = await verifiedCloudRemoval(context, snapshot);
  const last = confirmed?.progress.completed.at(-1);
  if (last?.completion.generation === result.generation && isDeepStrictEqual(last.completion.entry, entry) &&
      isDeepStrictEqual(last.intent, intent) && isDeepStrictEqual(confirmed.queues, before.queues) &&
      isDeepStrictEqual(confirmed.progress.completed.slice(0,-1), before.progress.completed)) return { state: "registry-retired" };
}

export async function retireRegistry(input, apply) {
  try {
    const context = copyRegistryDispatch(input);
    if (!separateRetirementAccess(context)) return unverified();
    const snapshot = await sampleClosedDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    const before = await candidate(context, snapshot);
    if (!before) return unverified();
    const permission = permissionFor(before);
    if (!await allowed(context, permission)) return unverified();
    const fresh = await sampleClosedDrain(context);
    if (!isDeepStrictEqual(snapshot, fresh)) return alertOrUnknown(fresh);
    const again = await candidate(context, fresh);
    if (!again || !isDeepStrictEqual(again.target, before.target) || !isDeepStrictEqual(again.stage, before.stage) ||
        !isDeepStrictEqual(again.progress, before.progress) || !isDeepStrictEqual(again.queues, before.queues)) return unverified();
    let started = false;
    let recorded;
    const authorize = async (owned) => {
      if (started) return false;
      started = true;
      recorded = await recordIntent(before, permission, owned);
      return !!recorded;
    };
    const { generation, created } = before.target.expected.repository;
    const result = await apply({
      ...before.scope.reader, generations: { [previewRegistryLogicalId]: generation },
      created, imageDigest: permission.image_digest, authorize,
      ...(before.scope.publication ? { history: before.scope.publication.history } : {}),
      recheck: () => recorded?.recheck(),
    });
    const completed = recorded && isDeepStrictEqual(result?.generations,{}) &&
      await confirmRemoval(before, permission, recorded.stored);
    return completed || alertOrUnknown(await sampleClosedDrain(context));
  } catch {
    return unverified();
  }
}

export async function verifyPreviewCloudRemoval(input) {
  try {
    const context = copyRegistryDispatch(input);
    if (!separateRetirementAccess(context)) return unverified();
    const snapshot = await sampleClosedDrain(context);
    if (snapshot.state !== "planned") return snapshot;
    if (await verifiedCloudRemoval(context, snapshot)) {
      return {state: "cloud-removed", merged: snapshot.closure.merged, database: snapshot.closure.database};
    }
  } catch {
    return unverified();
  }
  return unverified();
}
