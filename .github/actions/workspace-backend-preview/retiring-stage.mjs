// The approved change records fix the inventoried generation. Never use a
// caller-supplied mode or list of former heads to bypass initial rollout checks.
import { previewFrontendGrantLogicalId } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { changedStageDigest, publishedIdentity } from "./completed-rollout.mjs";
import { liveRetirementStage, readRetirementStage, livePostDrainStage, readPostDrainStage } from "./queue-retirement-inventory.mjs";
import { liveUpdatedStage, readUpdatedStage, liveRemainingStage, readUpdatedDrain } from "./updated-stage.mjs";

export async function readRetiringStage(scope, target, snapshot, admission, serving) {
  const { reader, publication } = scope;
  if (!publication) return readRetirementStage(reader, target, snapshot, admission, serving);
  const sample = await readUpdatedStage(reader, target, snapshot, publication.history, admission, serving);
  return checkedStage(target, publication, sample);
}

export async function readRemainingStage({ reader, publication }, target, snapshot, remaining) {
  if (!publication) return readPostDrainStage(reader,target,snapshot,remaining);
  const sample = await readUpdatedDrain(reader,target,snapshot,publication.history,remaining);
  return checkedStage(target,publication,sample);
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

export async function liveRetiringStage({ reader, publication }, target, stage) {
  if (!publication) return liveRetirementStage(reader, target, stage);
  return verifySurvivors(reader,publication,target,stage,liveUpdatedStage);
}

export async function liveDrainedStage({reader,publication},target,stage) {
  if (!publication) return livePostDrainStage(reader,target,stage);
  return verifySurvivors(reader,publication,target,stage,liveRemainingStage);
}

function verifySurvivors(reader,publication,target,stage,verify) {
  const { rollout, writerEndpoint } = target.expected;
  const expected = { through: "api", history: publication.history, rollout, writerEndpoint };
  const grants = { ...stage.services.grants };
  delete grants[previewFrontendGrantLogicalId];
  const services = { ...stage.services, grants, pins: stage.pins };
  return stage.publication === publication.digest && publishedIdentity(target, stage, stage.pins) === publication.identity &&
    verify(reader, target, { stage, expected, services });
}
