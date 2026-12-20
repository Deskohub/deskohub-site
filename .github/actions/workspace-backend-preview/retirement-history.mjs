// A verified prefix is progress. A missing link, an unfinished step or any
// history at a later step blocks advancement. Read the entire fixed set of
// keys, including unused ones. A failed read is never evidence of absence.
import { isDeepStrictEqual } from "node:util";
import { previewDeliverySteps, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readRetirementRecord, unusedRetirementRecord } from "./retirement-journal.mjs";
import { imageRepositoryStepId, retirementSchema } from "./retirement-record.mjs";

const steps = [...previewDeliverySteps.map(({ id }) => id), imageRepositoryStepId];

async function phaseRecord(source) {
  if (await unusedRetirementRecord(source)) return null;
  return readRetirementRecord(source);
}

const readPair = async (source, stepId) => {
  const [intent, completion] = await Promise.all([
    phaseRecord({ ...source, stepId, phase: "intent" }),
    phaseRecord({ ...source, stepId, phase: "completion" }),
  ]);
  return { intent, completion };
};

function links({ entry, createdAt }, previous, snapshot, stored, first) {
  return entry.drain_generation === stored.generation &&
    entry.previous_generation === previous.generation && entry.before_digest === previous.digest &&
    entry.build_generation === stored.receipt.build_generation &&
    entry.approval_digest === stored.receipt.approval_digest &&
    entry.closed_at === snapshot.closure.closed_at && entry.workflow_id === snapshot.claim.workflow_id &&
    Date.parse(entry.observed_at) >= Date.parse(previous.createdAt) && Date.parse(createdAt) <= Date.now() &&
    (!first || (entry.writer_endpoint === first.writer_endpoint &&
      entry.callback_origin_digest === first.callback_origin_digest && entry.image_digest === first.image_digest));
}

export const retirementCompletion = (intent, digest, observedAt = new Date().toISOString()) => ({
  ...intent.entry, phase: "completion", observed_at: observedAt,
  intent_generation: intent.generation, after_digest: digest,
});

const confirms = (intent, { entry, createdAt }) =>
  Date.parse(entry.observed_at) >= Date.parse(intent.createdAt) && Date.parse(createdAt) <= Date.now() &&
  isDeepStrictEqual(entry, retirementCompletion(intent, entry.after_digest, entry.observed_at));

// The pending entry is supplied only by the invocation that just wrote
// it. Every subsequent invocation needs a verified completion as well.
export async function retirementProgress(source, snapshot, queues, pending) {
  if (queues?.removed.length !== previewQueueTopics.length) return;
  const pairs = await Promise.all(steps.map((id) => readPair(source, id)));
  let previous = queues.previous;
  const completed = [];
  for (const pair of pairs) {
    const { intent, completion } = pair;
    if (intent === undefined || completion === undefined) return;
    if (intent === null || completion === null) break;
    if (!links(intent, previous, snapshot, queues.stored, completed[0]?.intent.entry) ||
        !confirms(intent, completion)) return;
    completed.push(pair);
    previous = { generation: completion.generation, digest: completion.entry.after_digest, createdAt: completion.createdAt };
  }
  const index = completed.length;
  if (pending && (!links(pending, previous, snapshot, queues.stored, completed[0]?.intent.entry) ||
      !isDeepStrictEqual(pending, pairs[index]?.intent))) return;
  if (!pairs.slice(index).every(({ intent, completion }, offset) =>
    completion === null && (pending && offset === 0 || intent === null))) return;
  return { completed, previous, afterStep: steps[index - 1] ?? null, next: steps[index] };
}

export const retirementIntent = (before, markerDigest) => {
  const { snapshot, queues, progress, target } = before;
  const { claim } = snapshot;
  return {
    schema: retirementSchema,
    repository_id: claim.repository_id,
    pr_number: claim.pr_number,
    environment_id: claim.environment_id,
    head_sha: claim.head_sha,
    step_id: progress.next,
    phase: "intent",
    drain_generation: queues.stored.generation,
    previous_generation: progress.previous.generation,
    approval_digest: queues.stored.receipt.approval_digest,
    build_generation: snapshot.build.generation,
    writer_endpoint: target.expected.writerEndpoint,
    callback_origin_digest: target.expected.callbackOriginDigest,
    image_digest: target.expected.rollout.image_digest,
    before_digest: progress.previous.digest,
    marker_digest: markerDigest,
    workflow_id: claim.workflow_id,
    run_id: claim.run_id,
    run_attempt: claim.run_attempt,
    controller_sha: claim.workflow_sha,
    closed_at: snapshot.closure.closed_at,
    observed_at: new Date().toISOString(),
  };
};
