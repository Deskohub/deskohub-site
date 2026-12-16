// The settled readers reject a busy Alchemy lease by design. During the
// service apply, compare live resources against the privately held receipt.
// The state adapter still has to verify its own lease and pending generation.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewFoundationLogicalIds, previewFrontendGrantLogicalId,
  previewInitialServiceGrantLogicalIds, previewInitialServiceLogicalIds, previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observePreviewServices, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { verifyFirstRunResources } from "./cloud-run-residue.mjs";
import { matchesSettledStage, verifySettledFoundation } from "./foundation-inventory.mjs";
import { readPreviewFrontendAccess } from "./frontend-access.mjs";
import { hasExactKeys, hasStringFields, isObject } from "./inventory-evidence.mjs";
import { readPreviewServiceGrants, verifyLiveServiceGrants } from "./service-grants.mjs";
import { matchesServiceRuntimes, readPreviewServiceIdentities } from "./service-state.mjs";
import { verifyLiveAccount } from "./account-inventory.mjs";
import { verifyLiveDatabaseSecret } from "./database-secret.mjs";
import { confirmInitialDatabaseVersion, readPreviewDatabaseAccess } from "./database-version.mjs";
import { readFoundationAccountPolicies } from "./foundation-account-policies.mjs";
import { verifyFoundationIdentities } from "./identity-residue.mjs";
import { previewStageReader } from "./preview-state.mjs";
import { verifyLiveDrainQueues } from "./queue-inventory.mjs";

export async function verifyServicePrerequisites(options, foundation, created) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const { desired, request, accessToken } = reader;
    const [identities, policies, access, version, queues] = await Promise.all([
      verifyFoundationIdentities(reader),
      readFoundationAccountPolicies({ desired, request, accessToken }),
      readPreviewDatabaseAccess(reader),
      confirmInitialDatabaseVersion(reader, created),
      verifyLiveDrainQueues(reader, foundation.queuePolicies),
      verifyLiveDatabaseSecret(reader, foundation.database),
      ...Object.keys(previewAccountLogicalIds).map((role) =>
        verifyLiveAccount(reader, role, foundation.accounts[role].uniqueId)),
    ]);
    return identities && !!policies && isDeepStrictEqual(policies, foundation.accountPolicies) &&
      !!access && access === foundation.access && version && queues;
  } catch {
    return false;
  }
}

const allRows = Object.freeze([...previewFoundationLogicalIds, ...previewInitialServiceLogicalIds]);
const serviceIds = Object.values(previewServiceLogicalIds);
const invokerIds = Object.values(previewServiceInvokerLogicalIds);

const validEvidence = (proof) =>
  isObject(proof) &&
  hasExactKeys(proof, ["identities", "grants"]) &&
  hasStringFields(proof.identities, serviceIds) &&
  new Set(Object.values(proof.identities)).size === serviceIds.length &&
  hasStringFields(proof.grants, invokerIds);

const matchesService = (role, value, { desired }, { rollout, writerEndpoint }, receipt) =>
  value?.ready === true &&
  value.name === desired.resources.services[role] &&
  value.service_uid === receipt.identities[previewServiceLogicalIds[role]] &&
  value.service_generation === "1" &&
  value.commit_sha === desired.version.head_sha &&
  value.image_digest === rollout.image_digest &&
  value.deployment_id === rollout.deployment_id &&
  value.database_branch_id === rollout.database_branch_id &&
  value.branch_tag === desired.branch.backend_branch_tag &&
  value.database_version === "1" &&
  value.database_endpoint === writerEndpoint;

const readyServices = async (reader, expected, receipt) => {
  const [inventory, exact] = await Promise.all([
    observePreviewServices(reader),
    verifyFirstRunResources(reader),
  ]);
  if (!exact || !previewServiceRoles.every((role) =>
    inventory[role]?.state === "present" &&
    matchesService(role, inventory[role].value, reader, expected, receipt)
  )) return undefined;
  return inventory;
};

// This runs under the stage lease, immediately before the final policy
// write. A completed operation alone cannot prove the tagged routes work.
export async function verifyBeforeFrontend(options, expected, evidence) {
  try {
    const reader = previewStageReader(options);
    if (!reader || !validEvidence(evidence)) return false;
    const saved = structuredClone(evidence);
    return !!await readyServices(reader, expected, saved) &&
      await verifyLiveServiceGrants(reader, saved.grants) &&
      isDeepStrictEqual(evidence, saved);
  } catch {
    return false;
  }
}

const confirmedServices = async (reader, expected, receipt) => {
  const services = await readyServices(reader, expected, receipt);
  if (!services) return;
  const [identities, grants, frontend] = await Promise.all([
    readPreviewServiceIdentities({ ...reader, services }),
    readPreviewServiceGrants(reader),
    readPreviewFrontendAccess({ ...reader, deploymentId: expected.rollout.deployment_id }),
  ]);
  if (!identities || !grants || !frontend ||
      frontend.generation !== receipt.generations[previewFrontendGrantLogicalId] ||
      frontend.etag !== receipt.grants[previewFrontendGrantLogicalId]) return;
  for (const role of previewServiceRoles) {
    const serviceId = previewServiceLogicalIds[role];
    const invokerId = previewServiceInvokerLogicalIds[role];
    if (identities[role].generation !== receipt.generations[serviceId] ||
        identities[role].uid !== receipt.identities[serviceId] ||
        grants.generations[invokerId] !== receipt.generations[invokerId] ||
        grants.policies[role] !== receipt.grants[invokerId]) return;
  }
  return identities;
};

// After lease release, pin both sides of every read to the full generation
// map. Require all the original controls and only this deployment's access.
export async function readInitialServices({ reader: options, foundation, created, expected }, receipt) {
  try {
    const reader = previewStageReader(options);
    if (!reader || !isObject(receipt) || !hasExactKeys(receipt, ["identities", "grants", "generations"]) ||
        !hasStringFields(receipt.identities, serviceIds) ||
        !hasStringFields(receipt.grants, previewInitialServiceGrantLogicalIds) ||
        !await matchesSettledStage(reader, receipt.generations, allRows)) return;
    if (!await verifySettledFoundation(
      reader, foundation, created, receipt, expected.rollout.deployment_id
    )) return;
    const identities = await confirmedServices(reader, expected, receipt);
    if (matchesServiceRuntimes(identities, foundation.accounts) && await matchesSettledStage(reader, receipt.generations, allRows)) return identities;
  } catch {
    return;
  }
}
