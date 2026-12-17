// Drain receipt of one PR's on-demand Workspace preview.
//
// A protected controller records that the environment's queues were quiet
// before it closes the environment, then re-reads that record for cleanup.
// Each environment keeps at most one receipt at `drainReceiptKey(environmentId)`
// in the per-PR state bucket. It is written once with `ifGenerationMatch=0`,
// never replaced and never replayed: an ambiguous upload stays refused, and a
// later read finds whatever the bucket kept.
//
// The caller verifies all evidence and supplies its lowercase hex SHA-256
// digests; this module checks only their form and binds the receipt to the
// canonical desired environment, its PR and its head. A receipt is accepted
// only as the sole original generation of its key, with no replaced or
// soft-deleted generation, pinned across metadata, content and listing, and
// only as exactly its canonical bytes. No provider message, body or credential
// leaves this module.
import { Buffer } from "node:buffer";
import { buildRecordScope, readPinnedBytes } from "./build-record.mjs";
import {
  canonicalReceipt, decodeDrainReceipt, drainReceiptKey, maxDrainReceiptBytes, receiptBytes,
} from "./drain-record.mjs";
import { isObject, isUtcTimestamp, refuse } from "./inventory-evidence.mjs";
import { createDrainRecord, readDrainHistory, validRecordSource } from "./record-storage-write.mjs";

export { drainReceiptKey };

/** The receipt's bucket, key and binding, only for a canonical desired environment. */
const drainScope = (desired) => {
  const scope = buildRecordScope(desired);
  if (!scope) return undefined;
  return {
    bucket: scope.bucket,
    key: drainReceiptKey(scope.environmentId),
    repositoryId: scope.repositoryId,
    prNumber: scope.prNumber,
    environmentId: scope.environmentId,
    headSha: scope.canonical.version.head_sha,
  };
};

/**
 * The receipt's raw bytes as the sole original generation: content pinned to
 * the live generation, then a listing that names only that generation and
 * nothing soft-deleted. Fails on any doubt.
 */
const readSole = async (scope, accessToken, request) => {
  const { generation, bytes, createdAt } = await readPinnedBytes({
    request,
    accessToken,
    bucket: scope.bucket,
    key: scope.key,
    limit: maxDrainReceiptBytes,
    withCreationTime: true,
  });
  const { stored, softDeleted } = await readDrainHistory({ key: scope.key, accessToken, request });
  if (stored.length !== 1 || stored[0] !== generation || softDeleted.length !== 0) return undefined;
  if (!isUtcTimestamp(createdAt, { fractionalSeconds: true })) return undefined;
  return { generation, bytes, createdAt };
};

/**
 * Records one environment's drain receipt as the first and only generation of
 * its key, asking `authorize` once just before the upload. Resolves to
 * `{ state: "created", generation }` only after the stored bytes read back
 * exactly, pinned to that generation. Reasons: `invalid-input`, `unverified`,
 * `history-present`, `unauthorized`, `write-conflict`, `write-unconfirmed`.
 * Never retries and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown,
 *   receipt: unknown, authorize: unknown }} input
 * @returns {Promise<{ state: "created", generation: string } |
 *   { state: "refused", reason: string }>}
 */
export const writeDrainReceipt = async (input) => {
  let scope;
  let bytes;
  let observedAt;
  let source;
  try {
    // Copy everything before the first await.
    const { desired, accessToken, request, receipt, authorize } = isObject(input) ? input : {};
    scope = drainScope(desired);
    const record = scope && canonicalReceipt(receipt, scope);
    if (!record || !validRecordSource({ accessToken, request }) || typeof authorize !== "function") {
      return refuse("invalid-input");
    }
    bytes = receiptBytes(record);
    source = { accessToken, request, authorize };
    observedAt = record.observed_at;
  } catch {
    return refuse("invalid-input");
  }

  const written = await createDrainRecord({ key: scope.key, ...source, bytes });
  if (written.state !== "created") return refuse(written.reason);
  try {
    const read = await readSole(scope, source.accessToken, source.request);
    if (read?.generation === written.generation && Buffer.from(read.bytes).equals(bytes) &&
        Date.parse(read.createdAt) >= Date.parse(observedAt)) {
      return { state: "created", generation: written.generation };
    }
  } catch {
    // Unconfirmed below.
  }
  return refuse("write-unconfirmed");
};

/**
 * Reads one environment's drain receipt. Resolves to `{ generation, createdAt, receipt }`
 * only for the canonical receipt of this environment, PR and head, stored as
 * the sole original generation of its key; to `undefined` on any doubt,
 * including a missing receipt. Never writes and never throws.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<{ generation: string, createdAt: string, receipt: Record<string, string> } | undefined>}
 */
export const readDrainReceipt = async (input) => {
  try {
    const { desired, accessToken, request } = isObject(input) ? input : {};
    const scope = drainScope(desired);
    if (!scope || !validRecordSource({ accessToken, request })) return undefined;
    const read = await readSole(scope, accessToken, request);
    if (!read) return undefined;
    const receipt = decodeDrainReceipt(read.bytes, scope);
    if (!receipt) return undefined;
    if (Date.parse(read.createdAt) < Date.parse(receipt.observed_at)) return undefined;
    return { generation: read.generation, createdAt: read.createdAt, receipt };
  } catch {
    return undefined;
  }
};
