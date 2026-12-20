// Read-only status intent and receipt ledger for one PR preview head.
//
// Lists both the intent and receipt prefixes scoped to the canonical
// environment and head, matches every listed key and generation to its
// immutable journal record for the exact pinned coverage target, verifies
// intent/receipt pairing, timestamp ordering and status ID uniqueness, and
// rereads both full listings to confirm nothing changed during the read.
// Never writes and never throws; any uncertainty resolves to `undefined`.
import { buildRecordScope, checkRecordBucket } from "./build-record.mjs";
import { validRecordSource } from "./immutable-record.mjs";
import { evidenceDigest, isObject } from "./inventory-evidence.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { previewStatusReceiptVersions, previewStatusVersions } from "./record-storage-history.mjs";

/**
 * The bucket and target binding for a canonical desired environment on a
 * requestable branch and its exact five-string coverage target.
 */
export const previewStatusTargetScope = ({ desired, target }) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  const headSha = scope.canonical.version.head_sha;
  const headRef = scope.canonical.branch.head_ref;
  if (!requestableRef(headRef)) return undefined;
  const coverage = copyCoverageTarget(target);
  if (
    !coverage ||
    coverage.environment_id !== scope.environmentId ||
    coverage.pr_number !== scope.prNumber ||
    coverage.head_sha !== headSha
  ) {
    return undefined;
  }
  return {
    canonical: scope.canonical,
    coverage,
    bucket: scope.bucket,
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha,
    headRef,
    deploymentId: coverage.deployment_id,
    generation: coverage.generation,
  };
};

const sameVersions = (left, right) => {
  if (left.size !== right.size) return false;
  for (const [key, generation] of left) {
    if (right.get(key) !== generation) return false;
  }
  return true;
};

const receiptMatchesIntent = (receipt, intent) =>
  receipt.entry.intent_generation === intent.generation &&
  receipt.entry.intent_digest === evidenceDigest(intent.entry) &&
  receipt.entry.repository_id === intent.entry.repository_id &&
  receipt.entry.pr_number === intent.entry.pr_number &&
  receipt.entry.environment_id === intent.entry.environment_id &&
  receipt.entry.head_ref === intent.entry.head_ref &&
  receipt.entry.head_sha === intent.entry.head_sha &&
  receipt.entry.deployment_id === intent.entry.deployment_id &&
  receipt.entry.generation === intent.entry.generation &&
  receipt.entry.before_digest === intent.entry.before_digest;

/**
 * Reads the complete E2E status intent/receipt ledger for `desired` and
 * `target` using `readIntent` and `readReceipt`. Resolves to an array of
 * `{ intent, receipt }` in canonical lexicographic `before_digest` order
 * (`receipt` is `undefined` for an unpaired intent), `[]` when empty, or
 * `undefined` on any doubt. Never writes and never throws.
 */
export const readStatusLedger = async (input, { readIntent, readReceipt }) => {
  let scope;
  let accessToken;
  let request;
  try {
    // Copy every input once before the first await.
    if (!isObject(input)) return undefined;
    const { desired, target, accessToken: token, request: transport } = input;
    scope = previewStatusTargetScope({ desired, target });
    if (!scope || !validRecordSource({ accessToken: token, request: transport })) return undefined;
    accessToken = token;
    request = transport;
  } catch {
    return undefined;
  }

  try {
    await checkRecordBucket(request, accessToken, scope.bucket);
    const readListings = async () => {
      const intents = await previewStatusVersions(request, accessToken, scope.environmentId, scope.headSha);
      if (!intents) return undefined;
      const receipts = await previewStatusReceiptVersions(request, accessToken, scope.environmentId, scope.headSha);
      if (!receipts) return undefined;
      return { intents, receipts };
    };

    const first = await readListings();
    if (!first) return undefined;
    for (const beforeDigest of first.receipts.keys()) {
      if (!first.intents.has(beforeDigest)) return undefined;
    }

    const digests = [...first.intents.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const entries = [];
    const statusIds = new Set();

    for (const beforeDigest of digests) {
      const expectedIntentGeneration = first.intents.get(beforeDigest);
      const recordInput = {
        desired: scope.canonical,
        target: scope.coverage,
        beforeDigest,
        accessToken,
        request,
      };
      const intent = await readIntent(recordInput);
      if (!intent || intent.generation !== expectedIntentGeneration || intent.entry.before_digest !== beforeDigest) {
        return undefined;
      }
      const intentObserved = Date.parse(intent.entry.observed_at);
      const intentCreated = Date.parse(intent.createdAt);
      if (
        !Number.isFinite(intentObserved) ||
        !Number.isFinite(intentCreated) ||
        intentObserved > intentCreated ||
        intentCreated > Date.now()
      ) {
        return undefined;
      }

      const expectedReceiptGeneration = first.receipts.get(beforeDigest);
      let receipt;
      if (expectedReceiptGeneration !== undefined) {
        receipt = await readReceipt(recordInput);
        if (!receipt || receipt.generation !== expectedReceiptGeneration || !receiptMatchesIntent(receipt, intent)) {
          return undefined;
        }
        const receiptObserved = Date.parse(receipt.entry.observed_at);
        const receiptCreated = Date.parse(receipt.createdAt);
        if (
          !Number.isFinite(receiptObserved) ||
          !Number.isFinite(receiptCreated) ||
          intentCreated > receiptObserved ||
          receiptObserved > receiptCreated ||
          receiptCreated > Date.now()
        ) {
          return undefined;
        }
        if (statusIds.has(receipt.entry.status_id)) return undefined;
        statusIds.add(receipt.entry.status_id);
      }

      entries.push({ intent, receipt });
    }

    const second = await readListings();
    if (!second || !sameVersions(first.intents, second.intents) || !sameVersions(first.receipts, second.receipts)) {
      return undefined;
    }
    return entries;
  } catch {
    return undefined;
  }
};
