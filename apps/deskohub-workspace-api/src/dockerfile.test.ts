import { expect, test } from "bun:test";

test("the production deploy's untargeted build produces the production stage", async () => {
  const dockerfile = await Bun.file(
    new URL("../Dockerfile", import.meta.url)
  ).text();
  const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)$/gim)].map(
    ([, stage]) => stage
  );
  expect(stages.at(-1)).toBe("production");
});
