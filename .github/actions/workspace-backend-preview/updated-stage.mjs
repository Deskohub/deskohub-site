// Verify a complete updated rollout during admission and withdrawal.
import { isDeepStrictEqual } from "node:util";
import { previewFrontendGrantLogicalId, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  readChangedServices, readReopenedServices, verifyLiveChangedServices, verifyLiveReopenedServices,
} from "./changed-services.mjs";
import {
  matchesSettledStage, readDrainingFoundation, readServingFoundation,
} from "./foundation-inventory.mjs";
import { readPreviewFrontendAccess } from "./frontend-access.mjs";
import { verifyUpdatedDependencies } from "./initial-service-inventory.mjs";
import { assembleStage } from "./queue-retirement-inventory.mjs";
// A closed API and an admitted API have deliberately different readers.
// No caller can admit a partially updated service.
const apiClosed = { read: readChangedServices, verify: verifyLiveChangedServices };
const admitted = { read: readReopenedServices, verify: verifyLiveReopenedServices };
const admissions = new Map([
  ["api-closed", apiClosed], ["frontend-withdrawn", admitted], ["open", admitted],
]);

export async function liveUpdatedStage(reader, target, sample, progress = sample.stage.progress) {
  const { stage, expected, services } = sample;
  const phase = admissions.get(stage.admission);
  return !!phase && await verifyUpdatedDependencies(reader, target, { ...stage, progress }) &&
    await phase.verify(reader, expected, services);
}

export async function readUpdatedStage(reader, target, snapshot, history, admission, serving = false) {
  const phase = admissions.get(admission);
  if (!phase) return;
  const { rollout, writerEndpoint } = target.expected;
  const expected = { through: "api", history, rollout, writerEndpoint };
  const deploymentId = admission === "open" ? rollout.deployment_id : undefined;
  const publishing = snapshot.plan.remove.map(({ topic }) => topic);
  if (serving && !isDeepStrictEqual(publishing, previewQueueTopics)) return;
  const foundation = serving
    ? await readServingFoundation(reader, target.created, deploymentId)
    : await readDrainingFoundation(reader, target.created, deploymentId, publishing);
  if (!foundation) return;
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
  const stage = assembleStage(snapshot, foundation, rows, { admission, serving, publishing, remaining: previewQueueTopics });
  if (!stage) return;
  const sample = { stage, expected, services };
  const exact = () => matchesSettledStage(reader, stage.generations, Object.keys(stage.generations));
  if (await exact() && await liveUpdatedStage(reader, target, sample) && await exact()) return sample;
}
