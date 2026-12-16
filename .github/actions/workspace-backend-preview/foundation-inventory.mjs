// Confirm a just-created draining stage against its private Alchemy receipt.
// Never infer completion from an unclaimed, partial or interrupted stage.
import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewFoundationLogicalIds,
  previewQueueLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewAccountIdentities } from "./account-inventory.mjs";
import { observeCloudRunResidue } from "./cloud-run-residue.mjs";
import { readPreviewDatabaseSecret } from "./database-secret.mjs";
import { confirmInitialDatabaseVersion, isEmptyPreviewDatabase, readPreviewDatabaseAccess } from "./database-version.mjs";
import { readFoundationAccountPolicies } from "./foundation-account-policies.mjs";
import { readFoundationGrantState } from "./foundation-grants.mjs";
import { verifyFoundationIdentities } from "./identity-residue.mjs";
import { hasStringFields } from "./inventory-evidence.mjs";
import {
  generationPattern, listObjects, previewStagePrefix, previewStageReader, previewStateKey,
} from "./preview-state.mjs";
import { observeProjectGrants, observeProjectQueueEnqueuers } from "./project-grants.mjs";
import { observeQueueGrantTargets } from "./queue-inventory.mjs";

// A complete listing pins even the absence of the lease, service rows,
// publisher grants, outputs and any foreign keys under this exact prefix.
const matchesStage = async ({ desired, request, accessToken }, receipt) => {
  const { bucket, stage } = desired.resources.state;
  const expected = new Map(previewFoundationLogicalIds.map((id) => [previewStateKey(stage, id), receipt[id]]));
  const items = await listObjects(request, accessToken, bucket, previewStagePrefix(stage), expected.size + 1);
  if (items.length !== expected.size) return false;
  return items.every((item) => hasStringFields(item, ["name", "generation"]) &&
    expected.get(item.name) === item.generation && expected.delete(item.name));
};

const observe = async (reader, receipt, verifyDatabase) => {
  if (!await matchesStage(reader, receipt)) return undefined;
  const { desired, accessToken, request } = reader;
  const [
    identities, accounts, accountPolicies, grants, database, access, versionMatches, queues, run, project, enqueuers,
  ] = await Promise.all([
    verifyFoundationIdentities(reader),
    readPreviewAccountIdentities(reader),
    readFoundationAccountPolicies({ desired, accessToken, request }),
    readFoundationGrantState(reader),
    readPreviewDatabaseSecret(reader),
    readPreviewDatabaseAccess(reader),
    verifyDatabase(reader),
    observeQueueGrantTargets(reader),
    observeCloudRunResidue(reader),
    observeProjectGrants(reader),
    observeProjectQueueEnqueuers(reader),
  ]);
  if (!identities || !accounts || !accountPolicies || !grants || !database || !access || !versionMatches ||
      [run.services, run.revisions, project, enqueuers].some((value) => value !== "absent")) return undefined;

  // Also compare the independently pinned generation of every individual
  // row. A matching prefix before and after cannot substitute for this.
  const generations = { ...grants, [previewDatabaseSecretLogicalIds.secret]: database.generation };
  for (const [role, id] of Object.entries(previewAccountLogicalIds)) generations[id] = accounts[role].generation;
  const queuePolicies = {};
  for (const [topic, id] of Object.entries(previewQueueLogicalIds)) {
    const target = queues[topic];
    if (target?.state !== "present" || target.value.enqueuers !== "absent" ||
        target.value.pending !== false) return undefined;
    generations[id] = target.value.state_generation;
    queuePolicies[topic] = target.value.policy_etag;
  }
  if (!isDeepStrictEqual(generations, receipt) || !await matchesStage(reader, receipt)) return undefined;
  return { generations, accounts, accountPolicies, queuePolicies, database, access };
};

/** Private recheck evidence only. No secret payload, provider reply or credential is returned. */
const readFoundation = async (options, verifyDatabase) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const receipt = structuredClone(options.receipt);
    if (!hasStringFields(receipt, previewFoundationLogicalIds) ||
        !Object.values(receipt).every((value) => generationPattern.test(value))) return undefined;
    return await observe(reader, receipt, verifyDatabase);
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
