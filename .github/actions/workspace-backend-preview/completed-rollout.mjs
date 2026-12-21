// Shut down the current protected deployment using the original approved
// identity, even after the closure of a PR or loss of the old frontend.
import { isDeepStrictEqual } from "node:util";
import {
  desiredPreviewEnvironment, previewServiceInvokerLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyChangedImages } from "./changed-images.mjs";
import { distinctAccessTokens, evidenceDigest } from "./inventory-evidence.mjs";
import { approvalsOf } from "./preview-change-record.mjs";
import { readRolloutHistory } from "./rollout-ledger.mjs";
import { readProgress } from "./rollout-progress.mjs";

// IAM withdrawals change direct etags and parent generations. Everything
// below must remain unchanged from publishing through deletion of the last
// queue. A service recreated at the same commit is a different service.
export function publishedIdentity(target, stage, pins) {
  const { expected, created } = target;
  const { foundation, services } = stage;
  const accounts = Object.fromEntries(Object.entries(foundation.accounts).map(([role, row]) => [role, row.uniqueId]));
  const invokers = ["tasks-worker", "scheduler-worker"].map(role => services.grants[previewServiceInvokerLogicalIds[role]]);
  return evidenceDigest({
    approval: expected.approval, rollout: expected.rollout, repository: expected.repository, writer: expected.writerEndpoint, callback: expected.callbackOriginDigest,
    created, database: foundation.database, access: foundation.access,
    settings: foundation.settings, settingsAccess: foundation.settingsAccess, settingsVersion: foundation.settingsVersion,
    accounts, invokers, pins,
  });
}

export const changedStageDigest = (change, rollout, stage, pins, through = null) =>
  evidenceDigest({ change, rollout, stage, pins, through });

export function changeReaders(input, desired) {
  const { request, approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken } = input;
  const tokens = [approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken,
    ...[input.receiptAccessToken, input.journalAccessToken, input.retirementAccessToken].filter(value => value !== undefined)];
  if (!distinctAccessTokens(tokens) || typeof request !== "function") return;
  return {
    changes: { desired, request, accessToken: changeAccessToken },
    progress: { desired, request, accessToken: progressAccessToken },
  };
}

async function completedStep(source, change, next, build) {
  const [approval] = approvalsOf(change.entry);
  const desired = desiredPreviewEnvironment(approval);
  const progress = await readProgress({ ...source, desired }, change);
  const published = progress?.completed.at(-1);
  if (!published || progress.next || published.entry.step !== "publishing") return;
  const { entry } = published;
  const expectedBuild = next ? next.entry.build_generation : build.generation;
  if (entry.build_generation !== expectedBuild ||
      (next && (entry.image_digest !== next.entry.previous_image_digest ||
        Date.parse(published.createdAt) > Date.parse(next.entry.observed_at)))) return;
  return published;
}

export async function publishedRollout(input, desired, approval, build) {
  const readers = changeReaders(input, desired);
  if (!readers || !build || build.claim !== null) return;
  const chain = await readRolloutHistory(readers.changes, approval, input.workflowId);
  if (!chain?.records.length) return;
  // Bound requests to one prefix at a time. Every publishing record binds
  // its predecessors and the exact immutable change for that incoming head.
  const settled = [];
  let link;
  for (const [index, change] of chain.records.entries()) {
    // The first update came from an initial deployment. Each later one
    // names its immediate predecessor, including the final generation.
    if (change.entry.previous_publication_digest !== link) return;
    const published = await completedStep(readers.progress, change, chain.records[index + 1], build);
    if (!published) return;
    link = evidenceDigest({ change, published });
    settled.push(published);
  }
  const last = settled.at(-1);
  const change = chain.records.at(-1);
  return {
    history: chain.history, change, image: last.entry.image_digest, writer: change.entry.writer_endpoint,
    callbackOriginDigest: change.entry.callback_origin_digest,
    identity: last.entry.identity_digest, original: last.entry.stage_digest, createdAt: last.createdAt,
    digest: evidenceDigest({ chain, settled }), link,
  };
}

const matchesPublishedHead = ({ publication }, { expected }) =>
  expected.rollout.image_digest === publication.image && expected.writerEndpoint === publication.writer &&
  expected.callbackOriginDigest === publication.callbackOriginDigest;

export async function publishedAssets(scope, target) {
  const { publication, reader } = scope;
  return matchesPublishedHead(scope, target) &&
    await verifyChangedImages({ ...reader, history: publication.history, imageDigest: publication.image });
}

// The first deployment path keeps its original rules. A partially supplied
// pair can never silently downgrade an update to a first deployment.
export async function publishedScope(input, scope, build) {
  if (!scope) return;
  if (input.changeAccessToken === undefined && input.progressAccessToken === undefined) return scope;
  return verifiedPublication(input, scope, build, publishedAssets);
}

// The incoming image may now exist. The build or service controller checks
// the complete repository against both heads at its own pinned phase.
export const buildingFromPublication = (input, scope, serving) =>
  verifiedPublication(input, scope, serving, matchesPublishedHead);

async function verifiedPublication(input, scope, build, assets) {
  const { desired } = scope.reader;
  const observe = () => publishedRollout(input, desired, scope.approval, build);
  const publication = await observe();
  if (!publication) return;
  const stillCurrent = async () => isDeepStrictEqual(publication, await observe()) && await scope.stillCurrent();
  const verify = async (expected, ...extra) =>
    await assets({ publication, reader: scope.reader }, { expected }) &&
    await scope.verify(expected, ...extra) && await stillCurrent();
  return { ...scope, publication, stillCurrent, verify };
}
