import assert from "node:assert/strict";
import { test } from "node:test";
import { hasSingleJsonMember } from "./inventory-evidence.mjs";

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
