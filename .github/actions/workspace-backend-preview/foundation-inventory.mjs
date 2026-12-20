// Confirm a just-created draining stage against its private Alchemy receipt.
// Never infer completion from an unclaimed, partial or interrupted stage.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewFoundationLogicalIds,
  previewFrontendGrantLogicalId,
  previewInitialServiceDependents,
  previewPublishingDependents,
  previewQueueLogicalIds, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewAccountIdentities } from "./account-inventory.mjs";
import { observeCloudRunResidue } from "./cloud-run-residue.mjs";
import { readPreviewDatabaseSecret } from "./environment-secret.mjs";
import { confirmInitialDatabaseVersion, isEmptyPreviewDatabase, readPreviewDatabaseAccess } from "./database-version.mjs";
import { readFoundationAccountPolicies, readInitialServiceAccountPolicies } from "./foundation-account-policies.mjs";
import { readFoundationGrantState } from "./foundation-grants.mjs";
import { verifyFoundationIdentities } from "./identity-residue.mjs";
import { hasStringFields } from "./inventory-evidence.mjs";
import {
  generationPattern, listObjects, previewStagePrefix, previewStageReader, previewStateKey,
} from "./preview-state.mjs";
import { observeProjectGrants, observeProjectQueueEnqueuers } from "./project-grants.mjs";
import { observeQueueGrantTargets, observeQueuesAfterInterruptedDelete } from "./queue-inventory.mjs";

// A complete listing pins even the absence of the lease, service rows,
// publisher grants, outputs and any foreign keys under this exact prefix.
export const matchesSettledStage = async ({ desired, request, accessToken }, receipt, logicalIds) => {
  if (!hasStringFields(receipt, logicalIds) ||
      !Object.values(receipt).every((value) => generationPattern.test(value))) return false;
  const { bucket, stage } = desired.resources.state;
  const expected = new Map(logicalIds.map((id) => [previewStateKey(stage, id), receipt[id]]));
  const items = await listObjects(request, accessToken, bucket, previewStagePrefix(stage), expected.size + 1);
  if (items.length !== expected.size) return false;
  return items.every((item) => hasStringFields(item, ["name", "generation"]) &&
    expected.get(item.name) === item.generation && expected.delete(item.name));
};

const observe = async (reader, verifyDatabase, deploymentId, {
  publishing = [], serving = false, remaining = previewQueueTopics, marker,
} = {}) => {
  const { desired, accessToken, request } = reader;
  const [
    identities, accounts, accountPolicies, grants, database, access, versionMatches, queues, project, enqueuers,
  ] = await Promise.all([
    verifyFoundationIdentities(reader),
    readPreviewAccountIdentities(reader),
    deploymentId === undefined
      ? readFoundationAccountPolicies({ desired, accessToken, request })
      : readInitialServiceAccountPolicies({ desired, accessToken, request }, deploymentId),
    readFoundationGrantState(reader),
    readPreviewDatabaseSecret(reader),
    readPreviewDatabaseAccess(reader),
    verifyDatabase(reader),
    marker ? observeQueuesAfterInterruptedDelete(reader, marker) : observeQueueGrantTargets(reader),
    observeProjectGrants(reader),
    observeProjectQueueEnqueuers(reader),
  ]);
  if (!identities || !accounts || !accountPolicies || !grants || !database || !access || !versionMatches ||
      [project, enqueuers].some((value) => value !== "absent")) return undefined;

  // Also compare the independently pinned generation of every individual
  // row. A matching prefix before and after cannot substitute for this.
  const generations = { ...grants, [previewDatabaseSecretLogicalIds.secret]: database.generation };
  for (const [role, id] of Object.entries(previewAccountLogicalIds)) generations[id] = accounts[role].generation;
  const queuePolicies = {};
  for (const [topic, id] of Object.entries(previewQueueLogicalIds)) {
    const target = queues[topic];
    if (!remaining.includes(topic)) {
      if (target?.state !== "absent") return;
      continue;
    }
    if (target?.state !== "present" || target.value.enqueuers !== (publishing.includes(topic) ? "present" : "absent") ||
        !(target.value.pending === false || (serving && target.value.pending === true))) return undefined;
    generations[id] = target.value.state_generation;
    queuePolicies[topic] = target.value.policy_etag;
  }
  return { generations, accounts, accountPolicies, queuePolicies, database, access };
};

/** Private recheck evidence only. No secret payload, provider reply or credential is returned. */
const readFoundation = async (options, verifyDatabase) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const receipt = structuredClone(options.receipt);
    if (!await matchesSettledStage(reader, receipt, previewFoundationLogicalIds)) return undefined;
    const [evidence, run] = await Promise.all([
      observe(reader, verifyDatabase),
      observeCloudRunResidue(reader),
    ]);
    if (run.services !== "absent" || run.revisions !== "absent" ||
        !isDeepStrictEqual(evidence?.generations, receipt) ||
        !await matchesSettledStage(reader, receipt, previewFoundationLogicalIds)) return undefined;
    return evidence;
  } catch {
    return undefined;
  }
};

export const readPreviewFoundation = (options) => readFoundation(options, isEmptyPreviewDatabase);

// Keep the empty-stage reader separate: a serialized version can never
// substitute for proof that an initial secret has no versions. Require both
// the full version listing and the exact numbered version during handoff.
export const readPinnedPreviewFoundation = (options, created) =>
  readFoundation(options, (reader) => confirmInitialDatabaseVersion(reader, created));

// A drain can begin with only part of the environment still publishing.
// Each queue must have its complete canonical policy or no enqueuers.
export const readServingFoundation = (reader, created, deploymentId) =>
  observe(reader, (scope) => confirmInitialDatabaseVersion(scope, created), deploymentId, { publishing: previewQueueTopics, serving: true });

export const readDrainingFoundation = (reader, created, deploymentId, publishing) =>
  observe(reader, (scope) => confirmInitialDatabaseVersion(scope, created), deploymentId, { publishing });

export const readPostDrainFoundation = (reader, created, remaining, marker) =>
  observe(reader, (scope) => confirmInitialDatabaseVersion(scope, created), undefined, { remaining, marker });

// Each apply may change exactly those previous rows which gained downstream
// dependencies. A matching latest receipt alone cannot establish that fact.
export const matchesNewDependents = (before, after, dependencies) =>
  Object.entries(dependencies).every(([id, added]) =>
    typeof before[id] === "string" && typeof after[id] === "string" &&
    (after[id] !== before[id]) === (added.length > 0));

const verifyServingFoundation = async (reader, foundation, created, services, deploymentId, phase) => {
  if (typeof deploymentId !== "string" ||
      !matchesNewDependents(foundation.generations, services.generations, previewInitialServiceDependents)) return false;
  const actual = await observe(
    reader, (scope) => confirmInitialDatabaseVersion(scope, created), deploymentId, { publishing: phase.topics }
  );
  if (!actual) return false;
  const expected = structuredClone(foundation);
  for (const id of previewFoundationLogicalIds) expected.generations[id] = phase.generations[id];
  for (const [role, id] of Object.entries(previewAccountLogicalIds)) {
    expected.accounts[role].generation = expected.generations[id];
  }
  expected.accountPolicies["frontend-invoker"] = services.grants[previewFrontendGrantLogicalId];
  expected.queuePolicies = phase.queuePolicies;
  return isDeepStrictEqual(actual, expected);
};

export const verifySettledFoundation = (reader, foundation, created, services, deploymentId) =>
  verifyServingFoundation(reader, foundation, created, services, deploymentId, {
    topics: [], generations: services.generations, queuePolicies: foundation.queuePolicies,
  });

export const verifyPublishingFoundation = async ({ reader, foundation, created, expected }, services, publishing) => {
  if (!matchesNewDependents(services.generations, publishing.generations, previewPublishingDependents)) return false;
  return verifyServingFoundation(reader, foundation, created, services, expected.rollout.deployment_id, {
    topics: previewQueueTopics, generations: publishing.generations, queuePolicies: publishing.queuePolicies,
  });
};
