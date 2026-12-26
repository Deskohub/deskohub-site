// The journal covers two independent Alchemy stacks. Derive their exact
// positions from one verified prefix so a caller cannot skip either stack.
import { isDeepStrictEqual } from "node:util";
import { previewRecordRemoval } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { liveDeliveryStage, readDeliveryStage } from "./delivery-inventory.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { generationPattern } from "./preview-state.mjs";
import { afterRetirementStep, retiringRecordState } from "./retirement-history.mjs";
import { recordRetirementStepIds } from "./retirement-record.mjs";
import { includingDeployment, retiringVersion, sameRetiringRecord, withRetiringRecord } from "./retiring-record.mjs";
import { readRetiringRecordMarkers } from "./retiring-record-markers.mjs";

const position = ({ scope, progress }, advancing) => {
  if (scope.installation) return advancing ? afterRetirementStep(progress) : retiringRecordState(progress);
  return { afterStep: advancing ? progress.next : progress.afterStep, phase: null };
};

function environment(scope, target, phase) {
  return phase === null ? target : includingDeployment(scope, target);
}

export async function readRetiringDelivery(history, target, advancing = false) {
  const state = position(history, advancing);
  if (!state) return;
  const { scope } = history;
  const { afterStep, phase } = state;
  const current = environment(scope, target, phase);
  const stage = await readDeliveryStage(scope.reader, current, afterStep, scope.publication);
  return withRetiringRecord(scope, current, stage, phase);
}

export function recordDeliveryStep({ progress, scope, stage }) {
  const id = progress.next;
  if (!scope.installation || !recordRetirementStepIds.includes(id)) return;
  const { deploymentId, secret } = stage.record;
  const deployments = [{ deploymentId, phase: retiringRecordState(progress).phase }];
  const remove = id.slice("record-".length);
  const plan = previewRecordRemoval(scope.reader.desired.resources.pr_number, deployments, remove);
  const key = plan.before.records[0].identity.logicalIds.secret;
  const generations = { [key]: secret.generation, ...secret.grants };
  return { id, kind: "record", remove, deployments, generations, plan };
}

export function recordMarkers({ scope, stage }, step) {
  const { deploymentId, secret } = stage.record;
  return readRetiringRecordMarkers({ ...scope.reader, deploymentId, remove: step.remove, secret });
}

// During an environment write the record stack stays idle. During a
// record write the entire environment must still match its settled state.
// The marker reader independently pins the policy and the deleting rows.
export async function liveRetiringDelivery(before, step) {
  const { scope, stage, target } = before;
  const state = position(before, false);
  if (!state) return false;
  const { afterStep, phase } = state;
  const current = environment(scope, target, phase);
  if (step.kind !== "record") {
    return await liveDeliveryStage(scope.reader, current, afterStep, stage, scope.publication)
      && await sameRetiringRecord({ ...scope, action: step.id }, current, stage, phase);
  }
  const { record, ...settled } = stage;
  if (!isDeepStrictEqual(settled, await readDeliveryStage(scope.reader, current, afterStep, scope.publication))) return false;
  const proof = await retiringVersion(scope, target.bindings, record.secret);
  return proof?.installationDigest === record.installationDigest && isDeepStrictEqual(proof.version, record.version);
}

export function expectedRecordDelivery(stage, result, step) {
  const grant = step.remove !== "container";
  if (!isObject(result) || !hasExactKeys(result, grant ? ["generations", "policyEtag"] : ["generations"])) return;
  const { generations, policyEtag } = result;
  const { after } = step.plan;
  if (!isObject(generations) || !hasExactKeys(generations, after.logicalIds)) return;
  const { record, ...settled } = stage;
  if (!grant) return settled;
  if (!isIamPolicyEtag(policyEtag) || policyEtag === record.secret.policyEtag) return;
  // Every survivor in this record loses at least one outgoing edge.
  for (const id of after.logicalIds) {
    const pin = generations[id];
    if (typeof pin !== "string" || !generationPattern.test(pin) || pin === step.generations[id]) return;
  }
  const [{ identity: { logicalIds }, readers }] = after.records;
  const grants = Object.fromEntries(readers.map((role) => [logicalIds[role], generations[logicalIds[role]]]));
  const secret = { ...record.secret, generation: generations[logicalIds.secret], policyEtag, grants };
  return { ...settled, record: { ...record, secret } };
}
