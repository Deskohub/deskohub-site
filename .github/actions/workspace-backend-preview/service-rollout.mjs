import { expectedServicesAt } from "./service-rollout-evidence.mjs";
// Independent observation for the point between two service moves. The
// previous and incoming deployments must stay bound to the same database.
// Only provider reads run while Apply has a service marked as updating.
import { isDeepStrictEqual } from "node:util";
import {
  previewFrontendGrantLogicalId, previewQueueTopics, previewRolloutOrder,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { changedStageDigest } from "./completed-rollout.mjs";
import { verifyChangedImages } from "./changed-images.mjs";
import { readChangedServices, verifyLiveChangedServices } from "./changed-services.mjs";
import { verifyRolloutSources } from "./foundation-controller.mjs";
import { matchesSettledStage, readDrainingFoundation } from "./foundation-inventory.mjs";
import { verifyServicePrerequisites } from "./initial-service-inventory.mjs";
import { inspectRolloutRequest } from "./preview-change-controller.mjs";
import { readPreviewChange } from "./preview-change-journal.mjs";
import { observeProjectQueueEnqueuers } from "./project-grants.mjs";
import { assembleStage, retirementTarget } from "./queue-retirement-inventory.mjs";
import { readRolloutHistory } from "./rollout-ledger.mjs";
import { matchesResult, readProgress } from "./rollout-progress.mjs";

const closed = Object.freeze({
  admission: "api-closed", serving: false, publishing: Object.freeze([]), remaining: previewQueueTopics,
});

// Rebuild both bindings using the deployed assets. The old generation
// belongs only to its original declaration. The active slot must be idle
// at the new generation throughout the operation.
export async function rolloutEvidence(source) {
  const { context, journal, sandbox } = source;
  const change = await readPreviewChange(journal);
  if (!change) return;
  const { entry } = change;
  const progress = await readProgress(source.progress, change);
  const image = progress?.completed[0]?.entry;
  if (!image || image.step !== "image") return;
  const request = await inspectRolloutRequest(context, entry);
  if (!request || request.snapshot.build.generation !== image.build_generation) return;
  const { review, snapshot, scope } = request;
  const approval = review.change.nextApproval;
  const discover = async () => review.change.nextBinding;
  const [chain, previous, next] = await Promise.all([
    readRolloutHistory(journal, approval, context.workflowId),
    retirementTarget(scope, { generation: entry.build_generation, claim: null }),
    retirementTarget({ reader: sandbox, approval, discover }, snapshot.build),
  ]);
  if (!previous || !next || !isDeepStrictEqual(previous.bindings.database, next.bindings.database) ||
      !isDeepStrictEqual(chain?.records.at(-1), change) ||
      !isDeepStrictEqual(previous.created, next.created) ||
      !isDeepStrictEqual(previous.expected.repository, next.expected.repository) ||
      previous.bindings.rollout.image_digest !== entry.previous_image_digest ||
      next.bindings.rollout.image_digest !== image.image_digest ||
      previous.expected.callbackOriginDigest !== entry.previous_callback_origin_digest ||
      next.expected.callbackOriginDigest !== entry.callback_origin_digest ||
      next.expected.writerEndpoint !== entry.writer_endpoint) return;
  const verify = () => verifyRolloutSources({
    context: { approval, stillCurrent: scope.stillCurrent }, workflowId: context.workflowId, sandbox, discover,
  }, next.expected);
  return { source, request, chain, previous, next, verify, change, progress };
}

export async function liveRollout(evidence) {
  const { source, request, chain, previous, next, verify, change, progress } = evidence;
  const { review, scope } = request;
  const { journal, sandbox } = source;
  const [images, outgoing, incoming, project, history, recorded] = await Promise.all([
    verifyChangedImages({ ...sandbox, history: chain.history, imageDigest: next.bindings.rollout.image_digest }),
    scope.verify(previous.expected), verify(), observeProjectQueueEnqueuers(sandbox),
    readRolloutHistory(journal, review.change.nextApproval, source.context.workflowId),
    readProgress(source.progress, change),
  ]);
  return images && outgoing && incoming && project === "absent" &&
    isDeepStrictEqual(chain, history) && isDeepStrictEqual(progress, recorded) && await scope.stillCurrent();
}

export async function liveServiceMove(sample) {
  const { evidence, expected, stage, services } = sample;
  const { sandbox } = evidence.source;
  return await verifyServicePrerequisites(sandbox, stage.foundation, evidence.next.created) &&
    await verifyLiveChangedServices(sandbox, expected, services) && await liveRollout(evidence);
}

export async function readServiceMove(evidence, through) {
  const { source, chain, next, change, request } = evidence;
  const { sandbox } = source;
  const { snapshot, observe } = request;
  if (snapshot.plan.remove.length || (through !== null && !previewRolloutOrder.includes(through))) return;
  const foundation = await readDrainingFoundation(sandbox, next.created, undefined, []);
  if (!foundation) return;
  const expected = expectedServicesAt(next, chain.history, through);
  const services = await readChangedServices(sandbox, expected, foundation.accounts);
  if (!services) return;
  const { pins, ...rows } = services;
  rows.grants = { ...rows.grants, [previewFrontendGrantLogicalId]: foundation.accountPolicies["frontend-invoker"] };
  const stage = assembleStage(snapshot, foundation, rows, closed);
  if (!stage) return;
  const exact = () => matchesSettledStage(sandbox, stage.generations, Object.keys(stage.generations));
  const digest = changedStageDigest(change, expected.rollout, stage, pins, through);
  const sample = { evidence, expected, stage, services, digest };
  if (await exact() && await liveServiceMove(sample) &&
      isDeepStrictEqual(snapshot, await observe()) && await exact()) return sample;
}

export async function verifiedServiceMove(source) {
  const evidence = await rolloutEvidence(source);
  if (!evidence) return;
  const { progress } = evidence;
  const last = progress.completed.at(-1).entry.step;
  const sample = await readServiceMove(evidence, last === "image" ? null : last);
  if (sample && matchesResult(progress, sample.digest)) return sample;
}
