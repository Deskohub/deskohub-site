import { expectedServicesAt } from "./service-rollout-evidence.mjs";
// Verify a complete updated rollout during admission and withdrawal.
import { isDeepStrictEqual } from "node:util";
import { previewFrontendGrantLogicalId, previewQueueTopics, remainingPreviewQueues } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  readChangedServices, readReopenedServices, verifyLiveChangedServices, verifyLiveReopenedServices,
} from "./changed-services.mjs";
import {
  readPostDrainFoundation, readDrainingFoundation, readServingFoundation,
} from "./foundation-inventory.mjs";
import { readPreviewFrontendAccess } from "./frontend-access.mjs";
import { verifyUpdatedDependencies, verifyUpdatedDrain } from "./initial-service-inventory.mjs";
import { assembleStage, settledSurvivors } from "./queue-retirement-inventory.mjs";
// A closed API and an admitted API have deliberately different readers.
// No caller can admit a partially updated service.
const apiClosed = { read: readChangedServices, verify: verifyLiveChangedServices };
const admitted = { read: readReopenedServices, verify: verifyLiveReopenedServices };
const admissions = new Map([
  ["api-closed", apiClosed], ["frontend-withdrawn", admitted], ["open", admitted],
]);

export async function liveUpdatedStage(reader, target, sample, progress = sample.stage.progress) {
  return verifyUpdatedStage(reader, target, sample, progress, verifyUpdatedDependencies);
}

export const liveRemainingStage = (reader, target, sample) =>
  verifyUpdatedStage(reader, target, sample, sample.stage.progress, verifyUpdatedDrain);

async function verifyUpdatedStage(reader, target, sample, progress, dependencies) {
  const { stage, expected, services } = sample;
  const phase = admissions.get(stage.admission);
  return !!phase && await dependencies(reader, target, { ...stage, progress }) &&
    await phase.verify(reader, expected, services);
}

export async function readUpdatedStage(reader, target, snapshot, history, admission, serving = false) {
  const deploymentId = admission === "open" ? target.expected.rollout.deployment_id : undefined;
  const publishing = snapshot.plan.remove.map(({ topic }) => topic);
  if (serving && !isDeepStrictEqual(publishing, previewQueueTopics)) return;
  const foundation = serving
    ? await readServingFoundation(reader, target.created, deploymentId, target.recordDeployment)
    : await readDrainingFoundation(reader, target.created, deploymentId, publishing, target.recordDeployment);
  return sampleStage(reader, target, snapshot, history, {
    foundation, admission, serving, publishing, deploymentId, remaining:previewQueueTopics, live:liveUpdatedStage,
  });
}

export async function readUpdatedDrain(reader, target, snapshot, history, topics) {
  const remaining = remainingPreviewQueues(topics);
  if (!remaining || snapshot?.state !== "planned" || !snapshot.closure || snapshot.plan.remove.length !== 0) return;
  const { marker } = snapshot;
  const foundation = await readPostDrainFoundation(reader, target.created, remaining, marker, target.recordDeployment);
  return sampleStage(reader, target, snapshot, history, {
    foundation, admission:"api-closed", serving:false, publishing:[], remaining, marker, live:liveRemainingStage,
  });
}

async function sampleStage(reader, target, snapshot, history, {
  foundation, admission, serving, publishing, deploymentId, remaining, marker, live,
}) {
  const phase = admissions.get(admission);
  if (!foundation || !phase) return;
  const expected = expectedServicesAt(target, history, "api");
  const services = await phase.read(reader, expected, foundation.accounts);
  if (!services) return;
  const { identities, grants, generations } = services;
  const frontend = foundation.accountPolicies["frontend-invoker"];
  const rows = { identities, grants: { ...grants, [previewFrontendGrantLogicalId]: frontend }, generations: { ...generations } };
  if (deploymentId) {
    const access = await readPreviewFrontendAccess({ ...reader, deploymentId });
    if (!access || access.etag !== frontend) return;
    rows.generations[previewFrontendGrantLogicalId] = access.generation;
  }
  const stage = assembleStage(snapshot, foundation, rows, { admission, serving, publishing, remaining });
  if (!stage) return;
  const sample = { stage, expected, services };
  const exact = () => settledSurvivors(reader, stage, marker);
  if (await exact() && await live(reader, target, sample) && await exact()) return sample;
}
