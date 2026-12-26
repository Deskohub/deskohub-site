// Both the immutable images and the retained Cloud Run revisions must
// represent the same successive approvals for one PR and database.
import { previewRevisionTag } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { hexDigestPattern } from "./immutable-record.mjs";
import { copyDataFields, databaseEndpointPattern, denseDataArray, digestPattern } from "./inventory-evidence.mjs";
import { branchIdPattern, deploymentPattern, shaPattern } from "./target.mjs";

// A bounded scan reserves one additional revision for the incoming head.
export const maxChangedHeads = 999;

const recordPatterns = Object.freeze({
  head_sha: shaPattern,
  deployment_id: deploymentPattern,
  image_digest: digestPattern,
  database_branch_id: branchIdPattern,
  writer_endpoint: databaseEndpointPattern,
  // The digest of the head's verified canonical callback origin, never the origin.
  callback_origin_digest: hexDigestPattern,
});
const recordKeys = Object.keys(recordPatterns);

export const copyRolloutHistory = (history, incoming) => {
  const prior = denseDataArray(history, maxChangedHeads);
  if (!prior?.length) return;
  const tags = new Set([previewRevisionTag(incoming)]);
  const deployments = new Set();
  const origins = new Set();
  const records = [];
  for (const candidate of prior) {
    const head = copyDataFields(candidate, recordKeys);
    if (!head || !recordKeys.every((key) => typeof head[key] === "string" && recordPatterns[key].test(head[key]))) return;
    const tag = previewRevisionTag(head.head_sha);
    if (tags.has(tag) || deployments.has(head.deployment_id) || origins.has(head.callback_origin_digest)) return;
    if (records.length && (head.database_branch_id !== records[0].database_branch_id ||
        head.writer_endpoint !== records[0].writer_endpoint)) return;
    tags.add(tag);
    deployments.add(head.deployment_id);
    origins.add(head.callback_origin_digest);
    records.push(head);
  }
  return records;
};

// Test the entire prefix before closing access and again before committing
// the handoff. No new deployment may reclaim a retained revision tag or ID.
export function extendRolloutHistory(history, outgoing, nextApproval) {
  const prior = copyRolloutHistory([...history, outgoing], nextApproval.head_sha);
  if (!prior || prior.some(head => head.deployment_id === nextApproval.vercel_deployment_id)) return;
  return prior;
}
