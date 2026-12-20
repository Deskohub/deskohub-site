import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32c } from "../../../packages/workspace-cloud-run/src/crc32c.mjs";

// Published CRC-32C check values (RFC 3720 appendix B.4 and the common
// "123456789" check), not values derived from this implementation.
test("matches the standard CRC-32C check values", () => {
  assert.equal(crc32c(new Uint8Array()), 0);
  assert.equal(crc32c(new TextEncoder().encode("123456789")), 0xe3069283);
  assert.equal(crc32c(new Uint8Array(32)), 0x8a9136aa);
  assert.equal(crc32c(new Uint8Array(32).fill(0xff)), 0x62a8ab43);
  assert.equal(crc32c(Uint8Array.from({ length: 32 }, (_, index) => index)), 0x46dd794e);
  assert.equal(crc32c(Uint8Array.from({ length: 32 }, (_, index) => 31 - index)), 0x113fdb5c);
});

test("reads only the viewed bytes of a larger buffer", () => {
  const buffer = new TextEncoder().encode("xx123456789yy");
  assert.equal(crc32c(buffer.subarray(2, 11)), 0xe3069283);
});
