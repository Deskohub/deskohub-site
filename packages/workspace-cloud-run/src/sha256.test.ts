import { describe, expect, test } from "bun:test";
import { sha256Hex, sha256JsonHex } from "./sha256.mjs";

describe("sha256JsonHex", () => {
  test("digests JSON with every object's keys sorted, at any depth", () => {
    expect(
      sha256JsonHex({ b: [{ d: 1, c: "x" }], a: { f: null, e: true } })
    ).toBe(sha256Hex('{"a":{"e":true,"f":null},"b":[{"c":"x","d":1}]}'));
  });

  test("keeps array order and exact values", () => {
    const value = { names: ["a", "b"], claims: { generation: "7" } };
    expect(sha256JsonHex(value)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256JsonHex({ ...value, names: ["b", "a"] })).not.toBe(
      sha256JsonHex(value)
    );
    expect(sha256JsonHex({ ...value, claims: { generation: 7 } })).not.toBe(
      sha256JsonHex(value)
    );
  });
});
