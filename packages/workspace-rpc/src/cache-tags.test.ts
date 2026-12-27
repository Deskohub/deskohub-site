import { expect, test } from "bun:test";
import { Schema } from "effect";
import {
  CacheInvalidationRequest,
  Mutation,
  workspaceCacheTag,
  workspaceCacheTags,
} from "./cache-tags";

const decode = Schema.decodeUnknownSync(CacheInvalidationRequest);

test("the largest batch fits in the Cloud Tasks payload budget", () => {
  const prefix = "workspace-cdn:img:";
  const tags = Array.from({ length: 128 }, (_, index) =>
    workspaceCacheTag(
      `${prefix}${String(index).padStart(256 - prefix.length, '"')}`
    )
  );
  expect(tags.every((tag) => tag.length === 256)).toBe(true);
  const json = JSON.stringify(decode({ tags }));
  expect(Buffer.byteLength(json)).toBeLessThan(64 * 1024);
  expect(Buffer.from(json).toString("base64").length).toBeLessThan(100 * 1024);
});

test("rejects duplicate, empty, oversized and unknown tag batches", () => {
  const tag = workspaceCacheTags.reservations;
  expect(() => decode({ tags: [tag, tag] })).toThrow();
  expect(() => decode({ tags: [] })).toThrow();
  expect(() => decode({})).toThrow();
  expect(() => decode({ tags: ["workspace-unknown"] })).toThrow();
  expect(() =>
    decode({ tags: [`workspace-cdn:img:${"a".repeat(256)}`] })
  ).toThrow();
});

test("keeps tag-only payloads valid and accepts site-relative paths", () => {
  const tags = [workspaceCacheTags.reservations] as const;
  const wire = (payload: typeof CacheInvalidationRequest.Encoded) =>
    JSON.stringify(decode(payload));
  expect(wire({ tags })).toBe(JSON.stringify({ tags }));
  const withPaths = { tags, paths: ["/en-US/faq", "/"] } as const;
  expect(wire(withPaths)).toBe(JSON.stringify(withPaths));
});

test("rejects empty, duplicate and non-relative path batches", () => {
  const tags = [workspaceCacheTags.reservations];
  for (const paths of [
    [],
    ["/faq", "/faq"],
    [""],
    ["faq"],
    ["//attacker.invalid/faq"],
    ["https://attacker.invalid/faq"],
    ["/faq?x=1"],
    ["/fa q"],
    [`/${"a".repeat(1024)}`],
  ]) {
    expect(() => decode({ tags, paths })).toThrow();
  }
});

test("round trips a typed mutation", () => {
  const schema = Mutation(Schema.Boolean);
  const wire = { result: true, invalidated: [workspaceCacheTags.reservations] };
  expect(Schema.encodeSync(schema)(Schema.decodeSync(schema)(wire))).toEqual(
    wire
  );
});

test("accepts a request that carries only paths", () => {
  expect(decode({ paths: ["/en-US/admin"] })).toEqual({
    paths: ["/en-US/admin"],
  });
});
