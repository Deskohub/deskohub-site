// Reconstruct one PR's outgoing generations from the current approval,
// without trusting a list of commit IDs supplied by an operator.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys } from "./approval-record.mjs";
import { accessTokenPattern, copyDataFields } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { readPreviewChange, unusedPreviewChange } from "./preview-change-journal.mjs";
import { approvalsOf } from "./preview-change-record.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { copyRolloutHistory, maxChangedHeads } from "./rollout-history.mjs";

const storage = (source, row) => ({...source, desired: desiredPreviewEnvironment(row)});

async function trace(source, approval, workflow) {
  const prior = [];
  const seen = new Set();
  let until = Date.now();
  let row = approval;
  while (prior.length <= maxChangedHeads) {
    if (seen.has(row.head_sha)) return;
    seen.add(row.head_sha);
    const journal = storage(source, row);
    if (await unusedPreviewChange(journal)) return { root: journal, records: prior.reverse() };
    const stored = await readPreviewChange(journal);
    if (!stored || Date.parse(stored.createdAt) > until) return;
    const { entry } = stored;
    const [incoming, previous] = approvalsOf(entry);
    if (entry.workflow_id !== workflow || !isDeepStrictEqual(incoming,row)) return;
    prior.push(stored);
    until = Date.parse(entry.observed_at);
    row = previous;
  }
}

export const outgoingHead = (entry) => ({
  head_sha:entry.previous_head_sha, deployment_id:entry.previous_deployment_id,
  image_digest:entry.previous_image_digest, database_branch_id:entry.neon_branch_id,
  writer_endpoint:entry.writer_endpoint, callback_origin_digest:entry.previous_callback_origin_digest,
});

// Each change hands over from the origin the previous change brought in, and
// no outgoing head serves the current origin. The current origin digest is
// the last record's `callback_origin_digest`.
const continuousOrigins = (records, history) =>
  records.every(({entry}, index) =>
    index === 0 || entry.previous_callback_origin_digest === records[index - 1].entry.callback_origin_digest) &&
  !history.some(({callback_origin_digest}) => callback_origin_digest === records.at(-1)?.entry.callback_origin_digest);

// The original rollout had no handoff. Require both histories empty at
// that head. Every later link must be read back at its original generation.
export async function readRolloutHistory(reader, approval, workflow) {
  try {
    const { desired, accessToken, request } = reader;
    const canonical = canonicalDesired(desired);
    const current = copyDataFields(approval,approvalKeys);
    if (!canonical || !current || !currentBuildApproval([current],canonical) ||
        typeof accessToken!=="string" || !accessTokenPattern.test(accessToken) ||
        typeof request!=="function" || typeof workflow!=="string" || !/^[1-9][0-9]*$/.test(workflow)) return;
    const source = {accessToken,request};
    const chain = await trace(source,current,workflow);
    if (!chain) return;
    const {root, records}=chain;
    const history=records.length?copyRolloutHistory(records.map(({entry})=>outgoingHead(entry)), current.head_sha):[];
    if (!history || history.some(({deployment_id})=>deployment_id===current.vercel_deployment_id) ||
        !continuousOrigins(records, history)) return;
    for (const original of records) {
      const journal=storage(source, original.entry);
      if (!isDeepStrictEqual(original,await readPreviewChange(journal))) return;
      Object.freeze(original.entry);
      Object.freeze(original);
    }
    if (!await unusedPreviewChange(root)) return;
    return Object.freeze({records:Object.freeze(records),history:Object.freeze(history.map(Object.freeze))});
  } catch {
    return;
  }
}
