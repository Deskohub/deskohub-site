// The settled readers reject a busy Alchemy lease by design. During the
// service apply, compare live resources against the privately held receipt.
// The state adapter still has to verify its own lease and pending generation.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds, previewFoundationLogicalIds, previewFrontendGrantLogicalId,
  previewInitialServiceGrantLogicalIds, previewInitialServiceLogicalIds, previewServiceInvokerLogicalIds,
  previewServiceLogicalIds, previewPublishingLogicalIds, previewQueueLogicalIds, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observePreviewServices, observeRetiringServices, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { verifyFirstRunResources } from "./cloud-run-residue.mjs";
import { matchesSettledStage, verifyPublishingFoundation, verifySettledFoundation } from "./foundation-inventory.mjs";
import { readPreviewFrontendAccess } from "./frontend-access.mjs";
import { hasExactKeys, hasStringFields, isObject } from "./inventory-evidence.mjs";
import { readPreviewServiceGrants, verifyLiveClosedApiGrants, verifyLiveServiceGrants } from "./service-grants.mjs";
import { matchesServiceRuntimes, readPreviewServiceIdentities } from "./service-state.mjs";
import { verifyLiveAccount } from "./account-inventory.mjs";
import { verifyLiveDatabaseSecret, verifyLiveSettingsSecret } from "./environment-secret.mjs";
import { confirmInitialDatabaseVersion, confirmInitialSettingsVersion, readPreviewDatabaseAccess, readPreviewSettingsAccess } from "./secret-version.mjs";
import { readFoundationAccountPolicies, readInitialServiceAccountPolicies } from "./foundation-account-policies.mjs";
import { verifyFoundationIdentities } from "./identity-residue.mjs";
import { previewStageReader } from "./preview-state.mjs";
import { verifyPostDrainQueues, verifyLiveDrainQueues, verifyLivePublishingQueues, verifyLiveServingQueues } from "./queue-inventory.mjs";
import { readNewlyPublishedQueues } from "./published-queues.mjs";

// The frontend can be withdrawn independently of queue publishing. Pair
// each expected policy with the corresponding reader before verification.
const accountCheck = (foundation, deploymentId, frontend) => deploymentId === undefined
  ? { expectedPolicies: foundation.accountPolicies, readPolicies: readFoundationAccountPolicies }
  : {
      expectedPolicies: { ...foundation.accountPolicies, "frontend-invoker": frontend },
      readPolicies: (accounts) => readInitialServiceAccountPolicies(accounts, deploymentId),
    };

async function verifyLiveFoundation(options, foundation, created, phase) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const { desired, request, accessToken } = reader;
    const accounts = { desired, request, accessToken };
    const { expectedPolicies, readPolicies, verifyQueues, progress } = phase;
    const [identities, policies, access, version, queues, settingsAccess, settingsVersion] = await Promise.all([
      verifyFoundationIdentities(reader, phase.recordDeployment),
      readPolicies(accounts),
      readPreviewDatabaseAccess(reader),
      confirmInitialDatabaseVersion(reader, created),
      verifyQueues(reader, progress),
      readPreviewSettingsAccess(reader),
      confirmInitialSettingsVersion(reader, foundation.settingsVersion),
      verifyLiveDatabaseSecret(reader, foundation.database),
      verifyLiveSettingsSecret(reader, foundation.settings),
      ...Object.keys(previewAccountLogicalIds).map((role) =>
        verifyLiveAccount(reader, role, foundation.accounts[role].uniqueId)),
    ]);
    return identities && !!policies && isDeepStrictEqual(policies, expectedPolicies) &&
      !!access && access === foundation.access && version && queues &&
      !!settingsAccess && settingsAccess === foundation.settingsAccess && settingsVersion;
  } catch {
    return false;
  }
}

export const verifyServicePrerequisites = (options, foundation, created, recordDeployment) =>
  verifyLiveFoundation(options, foundation, created, {
    ...accountCheck(foundation), verifyQueues: verifyLiveDrainQueues, progress: foundation.queuePolicies, recordDeployment,
  });

const allRows = Object.freeze([...previewFoundationLogicalIds, ...previewInitialServiceLogicalIds]);
const serviceIds = Object.values(previewServiceLogicalIds);
const invokerIds = Object.values(previewServiceInvokerLogicalIds);

const validEvidence = (proof) =>
  isObject(proof) &&
  hasExactKeys(proof, ["identities", "grants"]) &&
  hasStringFields(proof.identities, serviceIds) &&
  new Set(Object.values(proof.identities)).size === serviceIds.length &&
  hasStringFields(proof.grants, invokerIds);

const matchesService = (role, value, { desired }, { rollout, writerEndpoint, callbackOriginDigest }, receipt, closed) =>
  (closed && role === "api" ? value?.closed === true : value?.ready === true) &&
  value.name === desired.resources.services[role] &&
  value.service_uid === receipt.identities[previewServiceLogicalIds[role]] &&
  value.service_generation === "1" &&
  value.commit_sha === desired.version.head_sha &&
  value.image_digest === rollout.image_digest &&
  value.deployment_id === rollout.deployment_id &&
  value.database_branch_id === rollout.database_branch_id &&
  value.branch_tag === desired.branch.backend_branch_tag &&
  value.database_version === "1" &&
  value.database_endpoint === writerEndpoint &&
  (role !== "tasks-worker" || value.callback_origin_digest === callbackOriginDigest);

const readyServices = async (reader, expected, receipt, closed = false) => {
  const [inventory, exact] = await Promise.all([
    closed ? observeRetiringServices(reader) : observePreviewServices(reader),
    verifyFirstRunResources(reader),
  ]);
  if (!exact || !previewServiceRoles.every((role) =>
    inventory[role]?.state === "present" &&
    matchesService(role, inventory[role].value, reader, expected, receipt, closed)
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
export async function readInitialServices({ reader: options, foundation, created, expected, recordDeployment }, receipt) {
  try {
    const reader = previewStageReader(options);
    if (!reader || !isObject(receipt) || !hasExactKeys(receipt, ["identities", "grants", "generations"]) ||
        !hasStringFields(receipt.identities, serviceIds) ||
        !hasStringFields(receipt.grants, previewInitialServiceGrantLogicalIds) ||
        !await matchesSettledStage(reader, receipt.generations, allRows)) return;
    if (!await verifySettledFoundation(
      reader, foundation, created, receipt, expected.rollout.deployment_id, recordDeployment
    )) return;
    const identities = await confirmedServices(reader, expected, receipt);
    if (matchesServiceRuntimes(identities, foundation.accounts) && await matchesSettledStage(reader, receipt.generations, allRows)) return identities;
  } catch {
    return;
  }
}

// The stage cannot be read through the settled reader while this process
// holds its lease. Require the exact live services and every direct grant
// before adding each publisher. The state adapter separately pins the rows.
export async function verifyPublishingPrerequisites({ reader, foundation, created, expected, recordDeployment }, services, progress) {
  const { [previewFrontendGrantLogicalId]: frontend, ...grants } = services.grants;
  if (typeof expected.rollout.deployment_id !== "string") return false;
  const publishing = {
    ...accountCheck(foundation, expected.rollout.deployment_id, frontend),
    progress, verifyQueues: verifyLivePublishingQueues, recordDeployment,
  };
  const [accounts, routes] = await Promise.all([
    verifyLiveFoundation(reader, foundation, created, publishing),
    verifyBeforeFrontend(reader, expected, { identities: services.identities, grants }),
  ]);
  return accounts && routes;
}

// The same service UIDs, tagged revisions and worker invokers must
// continue to serve deliveries while new requests are being shut off.
export function verifyRetirementPrerequisites(reader, target, stage) {
  return verifyWorkers(reader, target, stage, stage.serving ? verifyLiveServingQueues : verifyLivePublishingQueues);
}

export const livePostDrainStage = (reader, target, stage) =>
  stage.admission === "api-closed" && stage.serving === false && stage.publishing.length === 0 &&
  verifyWorkers(reader, target, stage, verifyPostDrainQueues);

async function verifyWorkers(reader, { expected, created, recordDeployment }, stage, verifyQueues) {
  const { admission, services } = stage;
  const verifyInvokers = admission === "api-closed" ? verifyLiveClosedApiGrants : verifyLiveServiceGrants;
  return await liveDependencies(reader, expected, created, stage, verifyQueues, recordDeployment) &&
    !!await readyServices(reader, expected, services, admission === "api-closed") && await verifyInvokers(reader, services.grants);
}

// A service that has been updated has a different generation check and
// retains its prior revisions. Share all foundation and queue checks.
export const verifyUpdatedDependencies = (reader, { expected, created, recordDeployment }, stage) =>
  liveDependencies(reader, expected, created, stage,
    stage.serving ? verifyLiveServingQueues : verifyLivePublishingQueues, recordDeployment);

export const verifyUpdatedDrain = (reader, {expected,created,recordDeployment}, stage) =>
  stage.admission === "api-closed" && stage.serving === false && stage.publishing.length === 0 &&
  liveDependencies(reader, expected, created, stage, verifyPostDrainQueues, recordDeployment);

function liveDependencies(reader, expected, created, stage, verifyQueues, recordDeployment) {
  const { admission, foundation, services, progress } = stage;
  const deploymentId = admission === "open" ? expected.rollout.deployment_id : undefined;
  const options = {
    ...accountCheck(foundation, deploymentId, services.grants[previewFrontendGrantLogicalId]),
    progress,
    verifyQueues,
    recordDeployment,
  };
  return verifyLiveFoundation(reader, foundation, created, options);
}

const publishedRows = Object.freeze([...allRows, ...previewPublishingLogicalIds]);
const queueRows = Object.freeze([...Object.values(previewQueueLogicalIds), ...previewPublishingLogicalIds]);

// Keep initial and publishing receipts separate. The latter is not allowed
// to move any service, invoker, secret, version or established permission.
export async function readPublishingServices(context, services, publishing) {
  try {
    const { expected, foundation } = context;
    const reader = previewStageReader(context.reader);
    if (!reader || !isObject(publishing) || !hasExactKeys(publishing, ["generations", "queuePolicies"]) ||
        !hasStringFields(publishing.queuePolicies, previewQueueTopics) ||
        !await matchesSettledStage(reader, publishing.generations, publishedRows)) return;
    if (!await verifyPublishingFoundation({ ...context, reader }, services, publishing)) return;
    const [identities, queues] = await Promise.all([
      confirmedServices(reader, expected, services), readNewlyPublishedQueues(reader),
    ]);
    if (!matchesServiceRuntimes(identities, foundation.accounts) || !queues ||
        !isDeepStrictEqual(queues.queuePolicies, publishing.queuePolicies) ||
        !queueRows.every((id) => publishing.generations[id] === queues.generations[id])) return;
    if (await matchesSettledStage(reader, publishing.generations, publishedRows)) return identities;
  } catch {
    return;
  }
}
