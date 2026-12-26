// The approved change records fix the inventoried generation. Never use a
// caller-supplied mode or list of former heads to bypass initial rollout checks.
import { expectedServicesAt } from "./service-rollout-evidence.mjs";
import { includingDeployment, withRetiringRecord } from "./retiring-record.mjs";
import { previewFrontendGrantLogicalId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { changedStageDigest, publishedIdentity } from "./completed-rollout.mjs";
import { liveRetirementStage, readRetirementStage, livePostDrainStage, readPostDrainStage } from "./queue-retirement-inventory.mjs";
import { liveUpdatedStage, readUpdatedStage, liveRemainingStage, readUpdatedDrain } from "./updated-stage.mjs";

export async function readRetiringStage(scope, target, snapshot, admission, serving) {
  const { reader, publication } = scope;
  const inventory = includingDeployment(scope, target);
  const stage = publication
    ? checkedStage(target, publication, await readUpdatedStage(reader, inventory, snapshot, publication.history, admission, serving))
    : await readRetirementStage(reader, inventory, snapshot, admission, serving);
  return withRetiringRecord(scope, target, stage);
}

export async function readRemainingStage(scope, target, snapshot, remaining) {
  const { reader, publication } = scope;
  const inventory = includingDeployment(scope, target);
  const stage = publication
    ? checkedStage(target, publication, await readUpdatedDrain(reader, inventory, snapshot, publication.history, remaining))
    : await readPostDrainStage(reader, inventory, snapshot, remaining);
  return withRetiringRecord(scope, target, stage);
}

function checkedStage(target,publication,sample) {
  if (!sample) return;
  const { stage, services: { pins } } = sample;
  if (publishedIdentity(target, stage, pins) !== publication.identity) return;
  // The first withdrawal must start from the exact published receipt.
  // Later steps preserve the service pins and the same rollout proof.
  if (stage.admission === "open" && changedStageDigest(publication.change, target.bindings.rollout,
      { ...stage, serving:false }, pins, "publishing") !== publication.original) return;
  return { ...stage, publication: publication.digest, pins };
}

export async function liveRetiringStage(scope, target, stage) {
  const { reader, publication } = scope;
  const inventory = includingDeployment(scope, target);
  if (!publication) return liveRetirementStage(reader, inventory, stage);
  return verifySurvivors(reader, publication, inventory, stage, liveUpdatedStage);
}

export async function liveDrainedStage(scope, target, stage) {
  const { reader, publication } = scope;
  const inventory = includingDeployment(scope, target);
  if (!publication) return livePostDrainStage(reader, inventory, stage);
  return verifySurvivors(reader, publication, inventory, stage, liveRemainingStage);
}

function verifySurvivors(reader,publication,target,stage,verify) {
  const expected = expectedServicesAt(target, publication.history, "api");
  const grants = { ...stage.services.grants };
  delete grants[previewFrontendGrantLogicalId];
  const services = { ...stage.services, grants, pins: stage.pins };
  return stage.publication === publication.digest && publishedIdentity(target, stage, stage.pins) === publication.identity &&
    verify(reader, target, { stage, expected, services });
}
