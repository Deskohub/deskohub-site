import { types } from "node:util";
import { hasExactKeys } from "../../../packages/workspace-cloud-run/src/data-fields.mjs";
import { accessTokenPattern, readBoundedBody } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";

export { accessTokenPattern, hasExactKeys };

// Only start more provider reads while all completed checks agree. Always
// settle the in-flight requests before returning control to the caller.
const parallelReads = 4;
export const allInventoryChecksPass = async (checks) => {
  let next = 0;
  let holds = true;
  const worker = async () => {
    while (holds && next < checks.length) {
      const check = checks[next++];
      try {
        if (await check() !== true) holds = false;
      } catch {
        holds = false;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallelReads, checks.length) }, worker));
  return holds;
};

export const distinctAccessTokens = (tokens) =>
  new Set(tokens).size === tokens.length &&
  tokens.every((token) => typeof token === "string" && accessTokenPattern.test(token));

export const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isEmptyRecord = (value) => isObject(value) && Object.keys(value).length === 0;
export const isString = (value) => typeof value === "string" && value.length > 0;

// Copy a plain record once without invoking getters or accepting hidden,
// inherited or symbol fields. Callers check the values against their domain.
export const copyDataFields = (value, names) => {
  if (!isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== names.length) return;
  for (const name of names) {
    if (!Object.hasOwn(fields, name) || !fields[name].enumerable || !Object.hasOwn(fields[name], "value")) return;
  }
  return Object.fromEntries(names.map((name) => [name, fields[name].value]));
};

export { denseDataArray } from "../../../packages/workspace-cloud-run/src/data-fields.mjs";
export { sha256JsonHex as evidenceDigest } from "../../../packages/workspace-cloud-run/src/sha256.mjs";

// GitHub reports whole seconds. Google timestamps may include nanoseconds.
// Round-trip the whole seconds to reject normalized dates such as February 30.
const utcTimestampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;
export const isUtcTimestamp = (value, { fractionalSeconds = false } = {}) => {
  const match = isString(value) && utcTimestampPattern.exec(value);
  if (!match || (match[2] && !fractionalSeconds)) return false;
  const seconds = match[1] + ".000Z";
  const date = new Date(seconds);
  return Number.isFinite(date.getTime()) && date.toISOString() === seconds;
};

/**
 * Whether a JSON text that parsed as an object has a single top-level member.
 * Counted on the raw text: `JSON.parse` silently keeps only the last of
 * duplicate keys.
 */
export const hasSingleJsonMember = (text) => {
  let member = false;
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") depth -= 1;
    else if (char === ":" && depth === 1) member = true;
    else if (char === "," && depth === 1) return false;
  }
  return member;
};

// Inspect a single own field on a transport without reading getters or
// inheriting reader values. The transport itself need not be a plain record.
export const ownEnumerableValue = (value, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
};

// The secret version readers also require a plain record at this boundary.
export const ownDataField = (value, key) => {
  if (!isObject(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
  return ownEnumerableValue(value, key);
};

export const hasStringFields = (value, keys) =>
  isObject(value) && hasExactKeys(value, keys) && keys.every((key) => typeof value[key] === "string");

export const refuse = (reason) => ({ state: "refused", reason });
export const unknown = (reason) => ({ state: "unknown", reason });
export const absent = () => ({ state: "absent" });
export const present = (value) => ({ state: "present", value });

/** A fixed-reason failure. Its message never reaches the evidence. */
export class Unknown extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
export const fail = (reason) => {
  throw new Unknown(reason);
};

export const accountUniqueIdPattern = /^[1-9][0-9]{0,39}$/;
export const secretVersionPattern = /^[1-9][0-9]{0,9}$/;
export const hexDigestPattern = /^[0-9a-f]{64}$/;
export const databaseEndpointPattern = hexDigestPattern;
export const imageTagPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const iamPolicyEtagPattern = /^[A-Za-z0-9+/=_-]{1,256}$/;

/** Report only the fixed domain reason, never a transport error or its body. */
export const readBounded = async (response, limit, reason, signal) => {
  try {
    return await readBoundedBody(response, limit, signal);
  } catch {
    return fail(reason);
  }
};

export const parseJson = (bytes, reason) => {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail(reason);
  }
};

/** Runs `read` once, on first use, and shares its result or failure. */
export const once = (read) => {
  let pending;
  return () => (pending ??= read());
};

/** Compare a complete list with a required set without hiding duplicates. */
export const sameDistinctValues = (actual, expected) => {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const required = new Set(expected);
  return required.size === expected.length && actual.every((value) => required.delete(value)) && !required.size;
};

const maxDataDepth = 8;
/** Whether a value is a tree of plain records and arrays holding only data properties. */
export const isPlainData = (value, depth = 0) => {
  if (typeof value !== "object" || value === null) return typeof value !== "function" && typeof value !== "symbol";
  if (depth > maxDataDepth || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== (Array.isArray(value) ? Array.prototype : Object.prototype)) return false;
  const fields = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(fields).every(
    (key) => typeof key === "string" && Object.hasOwn(fields[key], "value") &&
      ((Array.isArray(value) && key === "length") ||
        (fields[key].enumerable && isPlainData(fields[key].value, depth + 1))),
  );
};

/** Nanoseconds since the epoch of a valid provider instant no later than now. */
export const observedNanoseconds = (value) => {
  if (!isUtcTimestamp(value, { fractionalSeconds: true })) fail("unverified");
  const fraction = value.length > 20 ? value.slice(20, -1) : "";
  const nanoseconds = BigInt(Date.parse(`${value.slice(0, 19)}Z`)) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
  if (nanoseconds >= (BigInt(Date.now()) + 1n) * 1_000_000n) fail("unverified");
  return nanoseconds;
};
