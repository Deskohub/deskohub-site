// A verified prefix is progress. A missing link, an unfinished step or any
// history at a later step blocks advancement. Read the entire fixed set of
// keys, including unused ones. A failed read is never evidence of absence.
//
// Two fixed sequences exist. The ordinary one retires the delivery steps,
// then the image repository, and proves every record step's keys unused. The
// installed one retires the frontend record first, the delivery steps through
// the API service, then the service and container records, then the rest. Once
// any intent exists, each sequence refuses the other's history.
import { isDeepStrictEqual } from "node:util";
import { previewDeliverySteps, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readRetirementRecord, unusedRetirementRecord } from "./retirement-journal.mjs";
import {
  imageRepositoryStepId, recordRetirementStepIds, retirementPhases, retirementSchema,
} from "./retirement-record.mjs";

const environmentSteps = Object.freeze([...previewDeliverySteps.map(({ id }) => id), imageRepositoryStepId]);
const [recordFrontend, recordServices, recordContainer] = recordRetirementStepIds;
const afterApi = environmentSteps.indexOf("api-service") + 1;
if (afterApi === 0 || environmentSteps[afterApi] !== "database-access") {
  throw new Error("The installed retirement sequence expects database access right after the API service.");
}
const installedSteps = Object.freeze([
  recordFrontend, ...environmentSteps.slice(0, afterApi), recordServices, recordContainer,
  ...environmentSteps.slice(afterApi),
]);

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

const unusedKeys = (source, stepIds) => Promise.all(stepIds.flatMap((stepId) =>
  retirementPhases.map((phase) => unusedRetirementRecord({ ...source, stepId, phase }))));

// The pending entry is supplied only by the invocation that just wrote
// it. Every subsequent invocation needs a verified completion as well.
async function verifiedProgress(sequence, unusedStepIds, source, snapshot, queues, pending) {
  if (queues?.removed.length !== previewQueueTopics.length) return;
  const [pairs, unused] = await Promise.all([
    Promise.all(sequence.map((id) => readPair(source, id))),
    unusedKeys(source, unusedStepIds),
  ]);
  if (!unused.every((value) => value === true)) return;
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
  return { completed, previous, afterStep: sequence[index - 1] ?? null, next: sequence[index] };
}

/**
 * The verified progress of the ordinary sequence, which also requires every
 * record step's keys to be positively unused.
 */
export const retirementProgress = (source, snapshot, queues, pending) =>
  verifiedProgress(environmentSteps, recordRetirementStepIds, source, snapshot, queues, pending);

/**
 * The verified progress of an installed preview's sequence: the frontend
 * record, the delivery steps through the API service, the service and
 * container records, then the remaining steps through the image repository.
 * `afterStep` is the step just before `next`, record steps included.
 */
export const installedRetirementProgress = (source, snapshot, queues, pending) =>
  verifiedProgress(installedSteps, [], source, snapshot, queues, pending);

/**
 * For a progress `installedRetirementProgress` returned, the last completed
 * environment step (`null` before any) and which records remain: `frontend`
 * until the frontend record is retired, `services` until the service record
 * is, `empty` until the container record is, then `null`. `undefined` for
 * anything that is not exactly such a progress.
 */
export function retiringRecordState(progress) {
  const completed = progress?.completed;
  if (!Array.isArray(completed) || completed.length > installedSteps.length) return;
  const done = installedSteps.slice(0, completed.length);
  if (!completed.every((pair, index) => pair?.intent?.entry?.step_id === done[index] &&
        pair?.completion?.entry?.step_id === done[index]) ||
      progress.afterStep !== (done.at(-1) ?? null) || progress.next !== installedSteps[completed.length]) return;
  return recordPosition(done);
}

// An expected position is useful only for the readback of this exact next
// operation. A later dispatch must always start from the confirmed prefix.
export function afterRetirementStep(progress) {
  if (!retiringRecordState(progress) || !progress.next) return;
  return recordPosition(installedSteps.slice(0, progress.completed.length + 1));
}

function recordPosition(done) {
  const environment = done.filter((id) => !recordRetirementStepIds.includes(id));
  const phase = !done.includes(recordFrontend) ? "frontend" :
    !done.includes(recordServices) ? "services" : !done.includes(recordContainer) ? "empty" : null;
  return Object.freeze({ afterStep: environment.at(-1) ?? null, phase });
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
