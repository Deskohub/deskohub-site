// Shared shape and storage checks of the write-once records in the per-PR
// state bucket: drain evidence and queue removal intents. Each kind keeps its
// own fields, key and binding; this module holds only what they share.
import { Buffer } from "node:buffer";
import { readPinnedBytes } from "./build-record.mjs";
import { isObject, isUtcTimestamp, parseJson } from "./inventory-evidence.mjs";

export const hexDigestPattern = /^[0-9a-f]{64}$/;

/** An exact JavaScript `toISOString()` value: UTC with milliseconds. */
export const isIsoInstant = (value) =>
  isUtcTimestamp(value, { fractionalSeconds: true }) && new Date(value).toISOString() === value;

/**
 * A copy of `value`, only when it is a plain object of exactly `fields` in
 * that order, each an enumerable string data property read once.
 */
export const canonicalFields = (value, fields) => {
  if (!isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || fields.some((field, index) => keys[index] !== field)) return undefined;
  const copy = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
    copy[field] = descriptor.value;
  }
  return copy;
};

export const canonicalBytes = (record) => new Uint8Array(Buffer.from(JSON.stringify(record)));

/**
 * The record `canonicalize` accepts from `bytes`, only when the bytes are
 * exactly its canonical JSON. Text decoding alone would also accept a UTF-8 BOM.
 */
export const decodeCanonical = (bytes, limit, canonicalize) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > limit) return undefined;
  const record = canonicalize(parseJson(bytes, "malformed"));
  if (record && Buffer.from(bytes).equals(canonicalBytes(record))) return record;
  return undefined;
};

/**
 * A write-once record's raw bytes as the sole original generation of `key`:
 * content pinned to the live generation, then a listing that names only that
 * generation and nothing soft-deleted. `readHistory` is the record kind's
 * fixed history reader. Resolves to `undefined` or fails on any doubt.
 */
export const readSoleGeneration = async ({ bucket, key, limit, accessToken, request, readHistory }) => {
  const { generation, bytes, createdAt } = await readPinnedBytes({
    request,
    accessToken,
    bucket,
    key,
    limit,
    withCreationTime: true,
  });
  const { stored, softDeleted } = await readHistory({ key, accessToken, request });
  if (stored.length !== 1 || stored[0] !== generation || softDeleted.length !== 0) return undefined;
  if (!isUtcTimestamp(createdAt, { fractionalSeconds: true })) return undefined;
  return { generation, bytes, createdAt };
};

/** Whether the bucket created a record no earlier than the time it states. */
export const createdNoEarlier = (createdAt, observedAt) => Date.parse(createdAt) >= Date.parse(observedAt);

/** Whether a sole-generation read is exactly the upload that named `generation`. */
export const confirmsUpload = (read, generation, bytes, observedAt) =>
  read?.generation === generation && Buffer.from(read.bytes).equals(bytes) &&
  createdNoEarlier(read.createdAt, observedAt);
