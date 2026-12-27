// A later GitHub status cannot resolve an uncertain write. Keep the complete
// per-head journal pinned through both writes and match every receipt to the
// status that immediately followed its recorded history.
import { isDeepStrictEqual } from "node:util";
import { formatE2EStatusDescription } from "../workspace-e2e-flows/flows.mjs";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { previewStatusRunUrl } from "./preview-commit-status.mjs";
import { publishedApprovalCovers } from "./publication-approval.mjs";
import { recordRunPermission } from "./preview-run-permission.mjs";
import {
  previewStatusSchema, readPreviewStatusIntent, unusedPreviewStatusIntent, writePreviewStatusIntent,
  previewStatusReceiptSchema, readPreviewStatusReceipt, unusedPreviewStatusReceipt, writePreviewStatusReceipt,
  readPreviewStatusLedger,
} from "./preview-status-journal.mjs";

const intentJournal = {
  schema: previewStatusSchema, unused: unusedPreviewStatusIntent,
  write: writePreviewStatusIntent, read: readPreviewStatusIntent,
};
const receiptJournal = {
  schema: previewStatusReceiptSchema, unused: unusedPreviewStatusReceipt,
  write: writePreviewStatusReceipt, read: readPreviewStatusReceipt,
};

export function matchesStatus(status, { kind, flows, run_id }) {
  const state = kind === "failed" ? "failure" : "success";
  return status?.state === state && status.description === formatE2EStatusDescription({ kind, flows }) &&
    status.target_url === previewStatusRunUrl(run_id);
}

function settled(ledger, history) {
  return ledger.every(({ intent, receipt }) => {
    if (!receipt) return false;
    const { status_id, status_digest } = receipt.entry;
    const row = history.find(({ status }) => status.id === status_id);
    return row?.digest === status_digest && row.beforeDigest === intent.entry.before_digest &&
      matchesStatus(row.status, intent.entry);
  });
}

function confirmation(intent, row) {
  const { repository_id, pr_number, environment_id, head_ref, head_sha,
    deployment_id, generation, before_digest } = intent.entry;
  return {
    repository_id, pr_number, environment_id, head_ref, head_sha, deployment_id, generation, before_digest,
    intent_generation: intent.generation, intent_digest: evidenceDigest(intent.entry),
    status_id: row.status.id, status_digest: row.digest,
  };
}

export async function readSettledStatusLedger(scope, source) {
  const read = () => readPreviewStatusLedger(scope);
  const prior = await read();
  if (!prior || !settled(prior, source.history)) return;
  const unchanged = async () => isDeepStrictEqual(prior, await read());
  // A failed subset can remain identical after the PR selects more flows.
  // Match the decision behind the visible status, including the requested
  // selection and outcome evidence. The original pre-write history is
  // checked in settled(). A sibling PR may have advanced the shared ledger.
  const confirmed = async (decision, { context, publication }) => {
    const row = prior.find(({ receipt }) => receipt.entry.status_id === source.before?.id);
    if (!row) return false;
    const { approval_generation: from, before_digest: _before, observed_at: _at, schema: _schema,
      ...recorded } = row.intent.entry;
    const { approval_generation: to, before_digest: _now, ...current } = decision;
    return isDeepStrictEqual(recorded, current) &&
      await publishedApprovalCovers(context, publication.target.expected.approval, from, to) &&
      await unchanged();
  };
  return { prior, read, unchanged, confirmed };
}

export async function statusPublication(scope, source) {
  const settledLedger = await readSettledStatusLedger(scope, source);
  if (!settledLedger) return;
  const { prior, read, unchanged, confirmed } = settledLedger;
  const journal = { ...scope, beforeDigest: source.digest };
  let intent;

  // A concurrent controller can use a different key if GitHub changed
  // between the two decisions. Only this call's own reservation may appear.
  const onlyAddition = async (receipt) => {
    const ledger = await read();
    if (!intent || ledger?.length !== prior.length + 1) return false;
    const index = ledger.findIndex(item => item.intent.entry.before_digest === source.digest);
    return index >= 0 && isDeepStrictEqual(ledger[index].intent, intent) &&
      isDeepStrictEqual(ledger[index].receipt, receipt) &&
      isDeepStrictEqual(ledger.filter((_, position) => position !== index), prior);
  };

  const reserve = async (decision, current) => {
    if (intent || decision.before_digest !== source.digest) return false;
    intent = await recordRunPermission(journal, decision,
      async () => await unchanged() && await current(), intentJournal);
    return !!intent && await current() && await onlyAddition();
  };

  // Only the call holding GitHub's verified POST reply can reach this
  // step. Never manufacture a receipt from a later listing alone.
  const confirm = async (accepted, observed, current) => {
    const row = observed?.history[0];
    if (!intent || !row || !isDeepStrictEqual(accepted, row) ||
        !matchesStatus(row.status, intent.entry) || row.beforeDigest !== source.digest) return false;
    const receipt = await recordRunPermission(journal, confirmation(intent, row),
      async () => await onlyAddition() && await current(), receiptJournal);
    return !!receipt && await current() && await onlyAddition(receipt);
  };
  return { confirmed, reserve, confirm };
}
