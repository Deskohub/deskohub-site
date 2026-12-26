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
import { isUnused } from "./record-storage-history.mjs";
import { isDeepStrictEqual } from "node:util";
import { buildRecordScope } from "./build-record.mjs";
import {
  canonicalReceipt, decodeDrainConfirmation, decodeDrainReceipt, drainConfirmationKey, drainConfirmationSchema,
  drainReceiptKey, maxDrainConfirmationBytes, maxDrainReceiptBytes,
} from "./drain-record.mjs";
import { canonicalBytes, confirmsUpload, createdNoEarlier, readSoleGeneration } from "./immutable-record.mjs";
import { copyDataFields, evidenceDigest, isObject, refuse } from "./inventory-evidence.mjs";
import {
  createDrainConfirmation, createDrainRecord, readConfirmationHistory, readDrainHistory, validRecordSource,
} from "./record-storage-write.mjs";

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

/** The receipt's raw bytes as the sole original generation of its key. */
const readSole = (scope, accessToken, request) =>
  readSoleGeneration({
    bucket: scope.bucket,
    key: scope.key,
    limit: maxDrainReceiptBytes,
    accessToken,
    request,
    readHistory: readDrainHistory,
  });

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
    bytes = canonicalBytes(record);
    source = { accessToken, request, authorize };
    observedAt = record.observed_at;
  } catch {
    return refuse("invalid-input");
  }

  const written = await createDrainRecord({ key: scope.key, ...source, bytes });
  if (written.state !== "created") return refuse(written.reason);
  try {
    const read = await readSole(scope, source.accessToken, source.request);
    if (confirmsUpload(read, written.generation, bytes, observedAt)) {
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
    if (!createdNoEarlier(read.createdAt, receipt.observed_at)) return undefined;
    return { generation: read.generation, createdAt: read.createdAt, receipt };
  } catch {
    return undefined;
  }
};

const confirmationFor = ({ receipt, generation }, observedAt) => ({
  schema: drainConfirmationSchema,
  repository_id: receipt.repository_id,
  pr_number: receipt.pr_number,
  environment_id: receipt.environment_id,
  head_sha: receipt.head_sha,
  receipt_generation: generation,
  receipt_digest: evidenceDigest(receipt),
  observed_at: observedAt,
});

const confirmationOf = async (source, stored, upload) => {
  const { desired, accessToken, request } = source;
  const scope = drainScope(desired);
  const read = await readSoleGeneration({
    bucket: scope.bucket, key: drainConfirmationKey(scope.environmentId), limit: maxDrainConfirmationBytes,
    accessToken, request, readHistory: readConfirmationHistory,
  });
  if (upload && !confirmsUpload(read, upload.generation, upload.bytes, upload.observedAt)) return;
  const entry = read && decodeDrainConfirmation(read.bytes, scope);
  if (!entry || !isDeepStrictEqual(entry, confirmationFor(stored, entry.observed_at)) ||
      !createdNoEarlier(entry.observed_at, stored.createdAt) ||
      !createdNoEarlier(read.createdAt, entry.observed_at)) return;
  return { ...stored, confirmationGeneration: read.generation, confirmedAt: read.createdAt };
};

// A caller can start a fresh first write, never nominate a generation to
// confirm. Losing the first response or failing the second inspection
// leaves an unusable receipt, even if a later run finds the queues empty.
export async function recordDrainEvidence(source, input, authorize, recheck) {
  try {
    const { desired, request, accessToken } = source;
    const scope = buildRecordScope(desired);
    if (!scope || typeof recheck !== "function") return false;
    const copy = { desired: scope.canonical, request, accessToken };
    const receipt = canonicalReceipt(input, drainScope(scope.canonical));
    if (!receipt) return false;
    const written = await writeDrainReceipt({ ...copy, receipt, authorize });
    return written.state === "created" && await confirmDrainReceipt(copy, written.generation, receipt, recheck);
  } catch {
    return false;
  }
}

async function confirmDrainReceipt(source, generation, receipt, recheck) {
  const stored = await readDrainReceipt(source);
  if (!stored || stored.generation !== generation || !isDeepStrictEqual(stored.receipt, receipt)) return false;
  const entry = confirmationFor(stored, new Date().toISOString());
  if (!createdNoEarlier(entry.observed_at, stored.createdAt)) return false;
  const bytes = canonicalBytes(entry);
  const unchanged = async () => isDeepStrictEqual(stored, await readDrainReceipt(source));
  const result = await createDrainConfirmation({
    key: drainConfirmationKey(receipt.environment_id), request: source.request,
    accessToken: source.accessToken, bytes,
    authorize: async () => await unchanged() && await recheck() === true && await unchanged(),
  });
  if (result.state !== "created" || !await unchanged()) return false;
  const read = await confirmationOf(source, stored, {
    generation: result.generation, bytes, observedAt: entry.observed_at,
  });
  return read !== undefined;
}

// A closure drain belongs to the entire environment. Either key, even
// without its partner or with only a soft-deleted version, ends updates.
export async function unusedClosureDrain(input) {
  try {
    const fields = copyDataFields(input, ["desired", "accessToken", "request"]);
    const scope = fields && buildRecordScope(fields.desired);
    if (!scope || !validRecordSource(fields)) return false;
    const source = { accessToken: fields.accessToken, request: fields.request };
    const receipt = { ...source, key: drainReceiptKey(scope.environmentId) };
    const confirmation = { ...source, key: drainConfirmationKey(scope.environmentId) };
    return isUnused(await readDrainHistory(receipt)) &&
      isUnused(await readConfirmationHistory(confirmation));
  } catch {
    return false;
  }
}

// Only this paired read is evidence for a closed PR. A lone receipt
// cannot say whether the post-upload inspection failed or ever ran.
export async function readConfirmedDrain(source) {
  try {
    const stored = await readDrainReceipt(source);
    if (stored) return await confirmationOf(source, stored);
  } catch {
    return undefined;
  }
}
