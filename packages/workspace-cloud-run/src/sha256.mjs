import { createHash } from "node:crypto";

/** The sha256 digest of bytes or a UTF-8 string, as lowercase hex. @param {string | Uint8Array} value */
export const sha256Hex = (value) =>
  createHash("sha256").update(value).digest("hex");

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The sha256 digest of JSON data, as lowercase hex. Every object's keys are
 * sorted first, at any depth, so the digest ignores property order. Array
 * order and exact values still count.
 * @param {unknown} value
 */
export const sha256JsonHex = (value) =>
  sha256Hex(
    JSON.stringify(value, (_, current) =>
      isRecord(current)
        ? Object.fromEntries(
            Object.keys(current)
              .sort()
              .map((key) => [key, current[key]])
          )
        : current
    )
  );
