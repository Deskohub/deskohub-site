// A missing queue alone never proves that this controller removed it.
// Start at the original drain receipt. Every missing prefix queue needs its
// own linked, immutable intent. No surviving queue may have any such history.
import { isDeepStrictEqual } from "node:util";
import {
  previewEnvironmentState, previewRegistryLogicalId, previewQueueLogicalIds, previewQueueTopics, remainingPreviewQueues,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { drainIdentity, drainStorage, precedesClosure } from "./drain-controller.mjs";
import { readConfirmedDrain } from "./drain-receipt.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previewRegistryStateKey } from "./registry-state.mjs";
import { listGeneration, previewStateKey, readObject } from "./preview-state.mjs";
import { readQueueRemoval, unusedQueueRemoval } from "./queue-removal-journal.mjs";
import { queueRemovalSchema } from "./queue-removal-record.mjs";

export const queueJournal = (context, scope, topic) => ({
  desired: scope.reader.desired, accessToken: context.journalAccessToken, request: context.request, topic,
});

export const remainingQueues = (snapshot) => remainingPreviewQueues(
  previewQueueTopics.filter((topic) => snapshot.queues[topic]?.state !== "absent")
);

const links = ({ entry, createdAt }, stored, previous, snapshot) =>
  entry.previous_generation === previous.generation && entry.drain_generation === stored.generation &&
  entry.closed_at === snapshot.closure.closed_at && entry.workflow_id === snapshot.claim.workflow_id &&
  entry.before_digest === previous.digest &&
  Date.parse(entry.observed_at) >= Date.parse(previous.createdAt) && Date.parse(createdAt) <= Date.now();

export async function removalHistory(context, scope, snapshot, remaining) {
  const stored = await readConfirmedDrain(drainStorage(context, scope));
  if (!precedesClosure(stored, snapshot) || Date.parse(snapshot.closure.closed_at) > Date.now() ||
      (scope.publication && Date.parse(scope.publication.createdAt) > Date.parse(stored.receipt.observed_at))) return;
  const removed = [];
  let previous = { generation: stored.generation, digest: stored.receipt.evidence_digest, createdAt: stored.confirmedAt };
  for (const topic of previewQueueTopics) {
    const source = queueJournal(context, scope, topic);
    if (remaining.includes(topic)) {
      if (!await unusedQueueRemoval(source)) return;
      continue;
    }
    const intent = await readQueueRemoval(source);
    if (!intent || !links(intent, stored, previous, snapshot)) return;
    removed.push(intent);
    previous = { generation: intent.generation, digest: intent.entry.after_digest, createdAt: intent.createdAt };
  }
  return { stored, removed, previous };
}

export const matchesRemovalHistory = (history, target, stage) => {
  const identity = drainIdentity(target, stage);
  return history.stored.receipt.approval_digest === identity.approval_digest &&
    history.stored.receipt.build_generation === identity.build_generation &&
    history.previous.digest === identity.evidence_digest;
};

// The stage store additionally checks the full row body, the exact change
// from the original generation, and ownership of the marker and lease.
export const removalMarker = (reader, topic) => deletingRow(reader, previewQueueLogicalIds[topic]);

export const deletingRow = (reader, id) =>
  markedRow(reader, id, previewStateKey(reader.desired.environment_id, id));

export const registryMarker = (reader) =>
  markedRow(reader, previewRegistryLogicalId, previewRegistryStateKey(reader.desired.environment_id));

async function markedRow({ request, accessToken }, id, key) {
  const args = [request, accessToken, previewEnvironmentState.bucket, key];
  const generation = await listGeneration(...args);
  if (!generation) return;
  const marker = await readObject(...args, generation);
  if (marker?.status !== "deleting" || marker.logicalId !== id || marker.fqn !== id ||
      generation !== await listGeneration(...args)) return;
  return { generation, digest: evidenceDigest(marker) };
}

export const removalIntent = (before, marker, after) => {
  const { snapshot, history, target, stage, remaining } = before;
  const { claim } = snapshot;
  const [topic] = remaining;
  return {
    schema: queueRemovalSchema,
    repository_id: claim.repository_id,
    pr_number: claim.pr_number,
    environment_id: claim.environment_id,
    head_sha: claim.head_sha,
    topic,
    drain_generation: history.stored.generation,
    previous_generation: history.previous.generation,
    row_generation: stage.generations[previewQueueLogicalIds[topic]],
    marker_generation: marker.generation,
    marker_digest: marker.digest,
    before_digest: history.previous.digest,
    after_digest: drainIdentity(target, after).evidence_digest,
    workflow_id: claim.workflow_id,
    run_id: claim.run_id,
    run_attempt: claim.run_attempt,
    controller_sha: claim.workflow_sha,
    closed_at: snapshot.closure.closed_at,
    observed_at: new Date().toISOString(),
  };
};

// Compare the original chain and the exact new entry. Object generations
// from two different storage keys are not globally unique.
export const appendedIntent = (previous, current, expected) => !!current &&
  isDeepStrictEqual(current.stored, previous.stored) &&
  isDeepStrictEqual(current.removed, [...previous.removed, expected]);
