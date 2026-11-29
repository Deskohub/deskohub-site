import { expect, test } from "bun:test";
import { Schema } from "effect";
import {
  CacheInvalidationRequest,
  cloudinaryImageTag,
  Mutation,
  workspaceCacheTags,
} from "./cache-tags";

const decode = Schema.decodeUnknownSync(CacheInvalidationRequest);

test("the largest batch fits in the Cloud Tasks payload budget", () => {
  const prefix = "workspace-cdn:img:";
  const tags = Array.from({ length: 128 }, (_, index) =>
    cloudinaryImageTag(String(index).padStart(256 - prefix.length, '"'))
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
  expect(() => decode({ tags: ["workspace-unknown"] })).toThrow();
  expect(() =>
    decode({ tags: [`workspace-cdn:img:${"a".repeat(256)}`] })
  ).toThrow();
});

test("round trips a typed mutation", () => {
  const schema = Mutation(Schema.Boolean);
  const wire = { result: true, invalidated: [workspaceCacheTags.reservations] };
  expect(Schema.encodeSync(schema)(Schema.decodeSync(schema)(wire))).toEqual(
    wire
  );
});
