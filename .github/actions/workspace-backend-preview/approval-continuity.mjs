// Offline proof that one PR's approval row stayed exactly the same in the
// approval ledger from one stored generation to the current one.
//
// `verifyApprovalContinuity` uses GET requests only, through the injected
// transport:
//
// 1. the current ledger (`readPreviewApprovalRecord`), which must be live at
//    `toGeneration` and hold the exact approval row;
// 2. when the generations differ, one complete, unpaged listing of every
//    stored version of the ledger key with its provider creation and
//    deletion times, and an empty soft-deleted listing;
// 3. each version on the trail from `fromGeneration` to `toGeneration`,
//    pinned with `generation` and `ifGenerationMatch`, which must decode as a
//    complete ledger holding the exact row;
// 4. the same two listings again, which must be unchanged;
// 5. the current ledger again, still live at `toGeneration` with the row.
//
// Chronology comes only from provider times, never from the numeric order of
// generations. The trail is accepted only when every version of the key
// orders strictly by creation time without overlap, and each version from
// the original to the current one was deleted at exactly the instant its
// successor was created. A gap, overlap, tie, extra live version, missing
// generation, soft-deleted history, pagination, an instant later than the
// local clock, or any change between the two passes answers `false`. That
// condition is conservative: a ledger replaced by Cloud Storage with any
// other timing never verifies. It never throws and never logs.
import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  approvalKeys,
  approvalRecordKey,
  decodeApprovalRecord,
  exactApprovalRow,
  maxApprovalRecordBytes,
  readPreviewApprovalRecord,
} from "./approval-record.mjs";
import { decimalPattern, storageRequest } from "./build-record.mjs";
import { copyDataFields, fail, isObject, isUtcTimestamp, parseJson, readBounded } from "./inventory-evidence.mjs";

const bucket = previewEnvironmentState.bucket;
const objectsUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o`;
const ledgerUrl = `${objectsUrl}/${encodeURIComponent(approvalRecordKey)}`;
const maxVersions = 1000;
const maxListingBytes = 512 * 1024;
const inputKeys = ["approval", "fromGeneration", "toGeneration", "accessToken", "request"];
const liveKeys = ["bucket", "name", "generation", "timeCreated"];
const noncurrentKeys = [...liveKeys, "timeDeleted"];

const isGeneration = (value) => typeof value === "string" && decimalPattern.test(value);

/** Nanoseconds since the epoch of a valid provider instant no later than now. */
const instant = (value) => {
  if (!isUtcTimestamp(value, { fractionalSeconds: true })) fail("unverified");
  const fraction = value.length > 20 ? value.slice(20, -1) : "";
  const nanoseconds = BigInt(Date.parse(`${value.slice(0, 19)}Z`)) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
  if (nanoseconds >= (BigInt(Date.now()) + 1n) * 1_000_000n) fail("unverified");
  return nanoseconds;
};

const readItem = (item) => {
  const live = copyDataFields(item, liveKeys);
  const fields = live ?? copyDataFields(item, noncurrentKeys);
  if (!fields || fields.bucket !== bucket || fields.name !== approvalRecordKey || !isGeneration(fields.generation)) {
    fail("unverified");
  }
  const created = instant(fields.timeCreated);
  const deleted = live ? undefined : instant(fields.timeDeleted);
  if (deleted !== undefined && deleted <= created) fail("unverified");
  return { generation: fields.generation, created, deleted };
};

/** One complete, unpaged listing of the ledger key with `flag`. */
const listLedger = async (request, accessToken, flag) => {
  const url = `${objectsUrl}?${new URLSearchParams({
    prefix: approvalRecordKey,
    [flag]: "true",
    maxResults: String(maxVersions),
    projection: "noAcl",
    fields: "items(bucket,name,generation,timeCreated,timeDeleted),nextPageToken",
  })}`;
  const response = await storageRequest(request, accessToken, url, { reason: "unverified" });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("unverified");
  }
  const body = parseJson(await readBounded(response, maxListingBytes, "unverified"), "unverified");
  const page = isObject(body) && (Object.keys(body).length === 0 ? { items: [] } : copyDataFields(body, ["items"]));
  if (!page || !Array.isArray(page.items) || page.items.length >= maxVersions) fail("unverified");
  return page.items.map(readItem);
};

/** Every stored version of the ledger, with no soft-deleted history. */
const readLedgerHistory = async (request, accessToken) => {
  const versions = await listLedger(request, accessToken, "versions");
  if ((await listLedger(request, accessToken, "softDeleted")).length) fail("unverified");
  if (new Set(versions.map(({ generation }) => generation)).size !== versions.length) fail("unverified");
  return versions;
};

/** The same versions with the same times, in any listing order. */
const sameHistory = (left, right) => {
  const canonical = (versions) =>
    JSON.stringify(
      versions
        .map(({ generation, created, deleted }) => [generation, String(created), String(deleted)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );
  return canonical(left) === canonical(right);
};

/** The generations from `from` to the live `to`, in provider-time order. */
const trailOf = (versions, from, to) => {
  const ordered = versions.toSorted((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
  for (const [index, version] of ordered.entries()) {
    const next = ordered[index + 1];
    if (version.deleted === undefined) {
      // Only the last version may be live, and it must be the current one.
      if (next || version.generation !== to) fail("unverified");
    } else if (!next || version.deleted > next.created) {
      // Every version lasts a positive time, so this also rejects a tie.
      fail("unverified");
    }
  }
  const start = ordered.findIndex(({ generation }) => generation === from);
  if (start === -1) fail("unverified");
  const trail = ordered.slice(start);
  for (let index = 1; index < trail.length; index++) {
    if (trail[index - 1].deleted !== trail[index].created) fail("unverified");
  }
  return trail.map(({ generation }) => generation);
};

/** The decoded ledger stored at exactly `generation`, live or noncurrent. */
const readLedgerVersion = async (request, accessToken, generation) => {
  const url = `${ledgerUrl}?${new URLSearchParams({ alt: "media", generation, ifGenerationMatch: generation })}`;
  const response = await storageRequest(request, accessToken, url, { reason: "unverified" });
  const encoding = response.headers.get("x-goog-stored-content-encoding");
  if (
    response.status !== 200 ||
    response.headers.get("x-goog-generation") !== generation ||
    (encoding !== null && encoding !== "identity")
  ) {
    await response.body?.cancel().catch(() => {});
    fail("unverified");
  }
  const approvals = decodeApprovalRecord(
    parseJson(await readBounded(response, maxApprovalRecordBytes, "unverified"), "unverified")
  );
  return approvals ?? fail("unverified");
};

const holds = (approvals, row) => approvals.some((other) => approvalKeys.every((key) => other[key] === row[key]));

/**
 * Whether the exact `approval` row was held by every ledger version from
 * `fromGeneration` through `toGeneration`, and `toGeneration` is still the
 * live ledger. Resolves to `false` on any doubt; never throws or logs.
 * @param {{
 *   approval: import("./provider-inventory.mjs").PreviewProviderApproval,
 *   fromGeneration: string,
 *   toGeneration: string,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<boolean>}
 */
export const verifyApprovalContinuity = async (input) => {
  try {
    const fields = copyDataFields(input, inputKeys);
    if (!fields || typeof fields.request !== "function") return false;
    const { fromGeneration, toGeneration, accessToken, request } = fields;
    if (!isGeneration(fromGeneration) || !isGeneration(toGeneration)) return false;
    const plain = copyDataFields(fields.approval, approvalKeys);
    const row = plain && exactApprovalRow(plain);
    if (!row) return false;

    const current = async () => {
      const record = await readPreviewApprovalRecord({ accessToken, request });
      return record?.generation === toGeneration && holds(record.approvals, row);
    };
    if (!(await current())) return false;
    if (fromGeneration !== toGeneration) {
      const history = await readLedgerHistory(request, accessToken);
      for (const generation of trailOf(history, fromGeneration, toGeneration)) {
        if (!holds(await readLedgerVersion(request, accessToken, generation), row)) return false;
      }
      if (!sameHistory(history, await readLedgerHistory(request, accessToken))) return false;
    }
    return await current();
  } catch {
    return false;
  }
};
