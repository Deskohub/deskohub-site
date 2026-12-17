// Shared shape and storage checks of the write-once records in the per-PR
// state bucket: drain receipts, queue removal intents, retirement records and
// deployment retirement plans and intents.
// Each kind keeps its own fields, key, binding and fixed storage writer; this
// module holds only what they share and never writes by itself.
import { Buffer } from "node:buffer";
import { checkRecordBucket, readPinnedBytes } from "./build-record.mjs";
import { accessTokenPattern, isObject, isUtcTimestamp, parseJson, refuse } from "./inventory-evidence.mjs";

export const hexDigestPattern = /^[0-9a-f]{64}$/;

/** An exact JavaScript `toISOString()` value: UTC with milliseconds. */
export const isIsoInstant = (value) =>
  isUtcTimestamp(value, { fractionalSeconds: true }) && new Date(value).toISOString() === value;

/**
 * A copy of `value`, only when it is a plain object of exactly `fields` in
 * that order, each an enumerable data property read once. Callers check the
 * copied values.
 */
export const orderedDataFields = (value, fields) => {
  if (!isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || fields.some((field, index) => keys[index] !== field)) return undefined;
  const copy = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !("value" in descriptor)) return undefined;
    copy[field] = descriptor.value;
  }
  return copy;
};

/**
 * A copy of `value`, only when it is a plain object of exactly `fields` in
 * that order, each an enumerable string data property read once.
 */
export const canonicalFields = (value, fields) => {
  const copy = orderedDataFields(value, fields);
  return copy && fields.every((field) => typeof copy[field] === "string") ? copy : undefined;
};

/**
 * A copy of `value`, only when it is a plain dense array of at most `limit`
 * enumerable data elements, each read once. Callers check the copied elements.
 */
export const denseDataArray = (value, limit) => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length > limit || keys.length !== length + 1) return undefined;
  const copy = [];
  for (let index = 0; index < length; index++) {
    if (keys[index] !== String(index)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, keys[index]);
    if (!descriptor?.enumerable || !("value" in descriptor)) return undefined;
    copy.push(descriptor.value);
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

export const validRecordSource = ({ accessToken, request }) =>
  typeof accessToken === "string" &&
  accessTokenPattern.test(accessToken) &&
  typeof request === "function";

/**
 * The write, read and unused checks of one write-once record kind, bound to
 * its fixed storage writer and history reader. `scopeOf` maps the caller's
 * input to `{ bucket, key, ... }` or `undefined`, synchronously; the kind's
 * `canonicalize` and `decode` bind an entry to that scope. Each operation
 * copies its whole input before the first await, never retries, never
 * throws and never returns a provider message, body or credential.
 * @param {{ scopeOf: (input: Record<string, unknown>) => ({ bucket: string, key: string } | undefined),
 *   canonicalize: (entry: unknown, scope: any) => (Record<string, string> | undefined),
 *   decode: (bytes: Uint8Array, scope: any) => (Record<string, string> | undefined),
 *   limit: number, create: (input: object) => Promise<object>,
 *   readHistory: (input: object) => Promise<{ stored: string[], softDeleted: string[] }> }} kind
 */
export const immutableJournal = ({ scopeOf, canonicalize, decode, limit, create, readHistory }) => {
  const readSole = (scope, accessToken, request) =>
    readSoleGeneration({ bucket: scope.bucket, key: scope.key, limit, accessToken, request, readHistory });

  /** Scope and source of a well-formed read input, else `undefined`. */
  const readTarget = (input) => {
    const fields = isObject(input) ? input : {};
    const { accessToken, request } = fields;
    const scope = scopeOf(fields);
    return scope && validRecordSource({ accessToken, request }) ? { scope, accessToken, request } : undefined;
  };

  const write = async (input) => {
    let scope;
    let bytes;
    let observedAt;
    let source;
    try {
      // Copy everything before the first await.
      const fields = isObject(input) ? input : {};
      const { accessToken, request, entry, authorize } = fields;
      scope = scopeOf(fields);
      const record = scope && canonicalize(entry, scope);
      if (!record || !validRecordSource({ accessToken, request }) || typeof authorize !== "function") {
        return refuse("invalid-input");
      }
      bytes = canonicalBytes(record);
      source = { accessToken, request, authorize };
      observedAt = record.observed_at;
    } catch {
      return refuse("invalid-input");
    }

    const written = await create({ key: scope.key, ...source, bytes });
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

  const read = async (input) => {
    try {
      const target = readTarget(input);
      if (!target) return undefined;
      const sole = await readSole(target.scope, target.accessToken, target.request);
      if (!sole) return undefined;
      const entry = decode(sole.bytes, target.scope);
      if (!entry || !createdNoEarlier(sole.createdAt, entry.observed_at)) return undefined;
      return { generation: sole.generation, createdAt: sole.createdAt, entry };
    } catch {
      return undefined;
    }
  };

  const unused = async (input) => {
    try {
      const target = readTarget(input);
      if (!target) return false;
      const { scope, accessToken, request } = target;
      await checkRecordBucket(request, accessToken, scope.bucket);
      const { stored, softDeleted } = await readHistory({ key: scope.key, accessToken, request });
      return stored.length === 0 && softDeleted.length === 0;
    } catch {
      return false;
    }
  };

  return Object.freeze({ write, read, unused });
};
