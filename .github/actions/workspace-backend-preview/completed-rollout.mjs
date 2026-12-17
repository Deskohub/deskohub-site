// Shut down the current protected deployment using the original approved
// identity, even after the closure of a PR or loss of the old frontend.
import { isDeepStrictEqual } from "node:util";
import {
  desiredPreviewEnvironment, previewServiceInvokerLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyChangedImages } from "./changed-images.mjs";
import { accessTokenPattern, evidenceDigest } from "./inventory-evidence.mjs";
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
    approval: expected.approval, rollout: expected.rollout, repository: expected.repository, writer: expected.writerEndpoint,
    created, database: foundation.database, access: foundation.access, accounts, invokers, pins,
  });
}

export const changedStageDigest = (change, rollout, stage, pins, through = null) =>
  evidenceDigest({ change, rollout, stage, pins, through });

export function changeReaders(input, desired) {
  const { request, approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken } = input;
  const tokens = [approvalAccessToken, sandboxAccessToken, changeAccessToken, progressAccessToken,
    ...[input.receiptAccessToken,input.journalAccessToken,input.retirementAccessToken,
      input.deploymentJournalAccessToken,input.releaseAccessToken,input.approvalWriterToken].filter(value=>value!==undefined)];
  if (!tokens.every(token => typeof token === "string" && accessTokenPattern.test(token)) ||
      new Set(tokens).size !== tokens.length || typeof request !== "function") return;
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
  for (const [index, change] of chain.records.entries()) {
    const published = await completedStep(readers.progress, change, chain.records[index + 1], build);
    if (!published) return;
    settled.push(published);
  }
  const last = settled.at(-1);
  const change = chain.records.at(-1);
  return {
    history: chain.history, change, image: last.entry.image_digest, writer: change.entry.writer_endpoint,
    identity: last.entry.identity_digest, original: last.entry.stage_digest, createdAt: last.createdAt,
    digest: evidenceDigest({ chain, settled }),
  };
}

export async function publishedAssets(scope, target) {
  const { publication, reader } = scope;
  const { rollout, writerEndpoint } = target.expected;
  return rollout.image_digest === publication.image && writerEndpoint === publication.writer &&
    await verifyChangedImages({ ...reader, history: publication.history, imageDigest: publication.image });
}

// The first deployment path keeps its original rules. A partially supplied
// pair can never silently downgrade an update to a first deployment.
export async function publishedScope(input, scope, build) {
  if (!scope) return;
  if (input.changeAccessToken === undefined && input.progressAccessToken === undefined) return scope;
  const { desired } = scope.reader;
  const observe = () => publishedRollout(input, desired, scope.approval, build);
  const publication = await observe();
  if (!publication) return;
  const stillCurrent = async () => isDeepStrictEqual(publication, await observe()) && await scope.stillCurrent();
  const verify = async (expected, ...extra) =>
    await publishedAssets({ publication, reader: scope.reader }, { expected }) &&
    await scope.verify(expected, ...extra) && await stillCurrent();
  return { ...scope, publication, stillCurrent, verify };
}
