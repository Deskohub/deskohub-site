import assert from "node:assert/strict";
import { test } from "node:test";
import { copyDataFields, evidenceDigest, hasSingleJsonMember } from "./inventory-evidence.mjs";

test("a parsed object needs exactly one top-level field, including duplicate keys in the JSON", () => {
  for (const [source, expected] of [
    ["{}", false],
    ['{"a":1}', true],
    ['{"a":1,"b":2}', false],
    ['{"a":1,"a":2}', false],
    ['{"a":1,"\\u0061":2}', false],
    ['{"a":["x","y",{"key":"value","other":null}]}', true],
    ['{"a":"escaped quote \\", followed by a comma"}', true],
    ['{"a":"escaped backslash \\\\","a":false}', false],
    ['{"a\\",b":{}}', true],
  ]) {
    assert.doesNotThrow(() => JSON.parse(source));
    assert.equal(hasSingleJsonMember(source), expected, source);
  }
});

test("a durable evidence digest ignores object property order but retains array order and exact values", () => {
  const snapshot = { names: ["a", "b"], claims: { status: "quiet", generation: "7" } };
  const expected = evidenceDigest(snapshot);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.equal(evidenceDigest({ claims: { generation: "7", status: "quiet" }, names: ["a", "b"] }), expected);
  assert.notEqual(evidenceDigest({ ...snapshot, names: ["b", "a"] }), expected);
  assert.notEqual(evidenceDigest({ ...snapshot, claims: { status: "quiet", generation: 7 } }), expected);
});


test("copy only own data fields from a plain record without invoking accessors", () => {
  const valid = { x: 1, y: 2 };
  const names = ["y", "x"];
  const copy = copyDataFields(valid, names);
  assert.deepEqual(copy, valid);
  valid.x = 0;
  assert.equal(copy.x, 1);
  for (const value of [
    null, [], { x: 1 }, { ...valid, z: 3 }, { ...valid, [Symbol("x")]: true },
    Object.create(valid), Object.defineProperty({ x: 1 }, "y", { value: 2 }),
    { x: 1, get y() { throw new Error("unexpected access"); } },
  ]) assert.equal(copyDataFields(value, names), undefined);
});
