// Continue from the exact digest of the final queue removal. Each step
// independently proves the absence of retired resources and verifies every
// survivor against its Alchemy row, including when no rows remain.
import { deliveryStage } from "./delivery-stage.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewFoundationSecrets,
  previewFrontendGrantLogicalId, previewServiceInvokerLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { decimalPattern } from "./build-record.mjs";
import { readDeliveryFoundation, verifyLiveDeliveryFoundation } from "./delivery-foundation.mjs";
import {
  readDeliveryServices, readUpdatedDeliveryServices, verifyLiveDeliveryServices, verifyLiveUpdatedDeliveryServices,
} from "./delivery-services.mjs";
import { matchesSettledStage } from "./foundation-inventory.mjs";
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { observeProjectGrants, observeProjectQueueEnqueuers } from "./project-grants.mjs";
import { verifyPostDrainQueues } from "./queue-inventory.mjs";
import { closedDrainTarget, deliveryTargetFromHistory } from "./queue-retirement-inventory.mjs";

export async function deliveryTarget(scope, build, progress) {
  const first = progress.completed[0]?.intent.entry;
  if (!first) return closedDrainTarget(scope, build);
  const hasSecret = !progress.completed.some(({ intent }) => intent.entry.step_id === "database-secret");
  const target = await deliveryTargetFromHistory(scope, build, first, hasSecret);
  if (target?.expected.rollout.image_digest === first.image_digest) return target;
}

// Live-only checks can run inside the restricted Alchemy lease.
export async function liveDeliveryStage(reader, target, afterStep, stage, publication) {
  const verifyServices = publication
    ? verifyLiveUpdatedDeliveryServices(reader,afterStep,{...target.expected,history:publication.history},
        {...stage.services,pins:stage.pins})
    : verifyLiveDeliveryServices(reader,afterStep,target.expected,stage.services);
  const [accounts, services, queues, project, publishers] = await Promise.all([
    verifyLiveDeliveryFoundation(reader, afterStep, target.created, stage.foundation, target.recordDeployment),
    verifyServices,
    verifyPostDrainQueues(reader, {}),
    observeProjectGrants(reader),
    observeProjectQueueEnqueuers(reader),
  ]);
  return accounts && services && queues && project === "absent" && publishers === "absent";
}

export async function readDeliveryStage(reader, target, afterStep, publication) {
  const foundation = await readDeliveryFoundation(reader, afterStep, target.created, target.recordDeployment);
  if (!foundation) return;
  const observed = publication
    ? await readUpdatedDeliveryServices(reader,afterStep,{...target.expected,history:publication.history},foundation.accounts)
    : await readDeliveryServices(reader, afterStep, target.expected, foundation.accounts);
  if (!observed) return;
  const {pins,...services}=observed;
  const frontend = foundation.accountPolicies["frontend-invoker"];
  if (frontend) services.grants[previewFrontendGrantLogicalId] = frontend;
  const generations = { ...foundation.generations, ...services.generations };
  const stage = {
    admission: "api-closed", serving: false, foundation, services, progress: {}, publishing: [], generations,
    ...(publication ? {publication:publication.digest,pins} : {}),
  };
  const exact = () => matchesSettledStage(reader, generations, deliveryStage(afterStep).remaining);
  if (await exact() && await liveDeliveryStage(reader, target, afterStep, stage, publication) && await exact()) return stage;
}

export const deliveryPolicy = ({ foundation, services }, step) => {
  if (step.kind === "account" || step.target === "tasks-invoker") {
    return foundation.accountPolicies[step.target];
  }
  if (step.target === "database") return foundation.access;
  if (step.target === "settings") return foundation.settingsAccess;
  return services.grants[previewServiceInvokerLogicalIds[step.target]];
};

function removeEvidence({ foundation, services }, step, policyEtag) {
  const { kind, target, rows } = step;
  if (kind === "grant") {
    if (target === "database") foundation.access = policyEtag;
    else if (target === "settings") foundation.settingsAccess = policyEtag;
    else if (target === "tasks-invoker") foundation.accountPolicies[target] = policyEtag;
    else services.grants[previewServiceInvokerLogicalIds[target]] = policyEtag;
  } else if (kind === "service") {
    delete services.identities[rows[0].logicalId];
    delete services.grants[previewServiceInvokerLogicalIds[target]];
  } else if (kind === "secret") {
    delete foundation[target];
    if (target === "settings") {
      delete foundation.settingsAccess;
      delete foundation.settingsVersion;
    } else delete foundation.access;
  } else if (kind === "account") {
    delete foundation.accounts[target];
    delete foundation.accountPolicies[target];
    if (target === "frontend-invoker") delete services.grants[previewFrontendGrantLogicalId];
  }
}

// The only permissible differences are these removed rows, the verified
// replacement policy and the new pins of parents losing their exact edges.
export function expectedDelivery(stage, result, step) {
  const grant = step?.kind === "grant";
  if (!step || !isObject(result) || !isObject(result.generations) ||
      !hasExactKeys(result, grant ? ["generations", "policyEtag"] : ["generations"])) return;
  if (grant && (!isIamPolicyEtag(result.policyEtag) || result.policyEtag === deliveryPolicy(stage, step))) return;
  const next = structuredClone(stage);
  const { generations, foundation, services } = next;
  for (const { logicalId } of step.rows) {
    if (!Object.hasOwn(generations, logicalId)) return;
    delete generations[logicalId];
    delete foundation.generations[logicalId];
    delete services.generations[logicalId];
  }
  if (step.kind === "service" && next.pins) delete next.pins[step.target];
  removeEvidence(next, step, result.policyEtag);
  const parents = new Set(step.rows.flatMap(({ parents }) => parents));
  for (const id of parents) {
    const generation = result.generations[id];
    if (typeof generation !== "string" || !decimalPattern.test(generation) || generation === generations[id]) return;
    const owner = Object.hasOwn(foundation.generations, id) ? foundation : services;
    owner.generations[id] = generation;
    generations[id] = generation;
  }
  for (const [role, account] of Object.entries(foundation.accounts)) {
    account.generation = generations[previewAccountLogicalIds[role]];
  }
  for (const [purpose, { secret }] of Object.entries(previewFoundationSecrets)) {
    if (foundation[purpose]) foundation[purpose].generation = generations[secret];
  }
  if (isDeepStrictEqual(result.generations, generations)) return next;
}
