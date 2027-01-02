import { expect, test } from "bun:test";
import { loadChunk } from "./load-chunk";

const failing = (failures: number) => {
  let attempts = 0;
  return {
    attempts: () => attempts,
    importChunk: async () => {
      attempts++;
      if (attempts <= failures) throw new Error("offline");
      return "module";
    },
  };
};

test("tries again after a failed download", async () => {
  const chunk = failing(1);
  expect(await loadChunk(chunk.importChunk)).toBe("module");
  expect(chunk.attempts()).toBe(2);
});

test("fails once its retries are used up", async () => {
  const chunk = failing(5);
  await expect(loadChunk(chunk.importChunk, { retries: 1 })).rejects.toThrow();
  expect(chunk.attempts()).toBe(2);
});

test("stops trying once the module is no longer wanted", async () => {
  const chunk = failing(5);
  await expect(
    loadChunk(chunk.importChunk, { wanted: () => false })
  ).rejects.toThrow();
  expect(chunk.attempts()).toBe(1);
});
