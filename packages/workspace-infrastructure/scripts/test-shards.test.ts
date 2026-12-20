import { expect, test } from "bun:test";
import root from "../../../turbo.json" with { type: "json" };
import { scripts } from "../package.json" with { type: "json" };
import { tasks } from "../turbo.json" with { type: "json" };

test("the infrastructure shards split only the package's complete test command", () => {
  expect(scripts.test).toBe("bun test --parallel=3");
  for (const shard of [1, 2] as const) {
    expect(scripts[`test:shard-${shard}`]).toBe(
      `${scripts.test} --shard=${shard}/2 --timings=./test-timings.json`
    );
  }
});

test("infrastructure shards inherit the full suite's prerequisites and external inputs", () => {
  // The graph-only task contributes the same input hash to every partition.
  expect(scripts).not.toHaveProperty("test:inputs");
  expect(tasks.test.dependsOn).toEqual(["$TURBO_EXTENDS$", "test:inputs"]);
  const shared = tasks["test:inputs"];
  expect(shared.dependsOn).toEqual(root.tasks.test.dependsOn);
  expect(shared.inputs).toEqual(
    expect.arrayContaining([
      "$TURBO_DEFAULT$",
      "$TURBO_ROOT$/tsconfig.json",
      "$TURBO_ROOT$/.github/actions/workspace-backend-preview/**",
      "$TURBO_ROOT$/.github/actions/workspace-e2e-flows/**",
      "$TURBO_ROOT$/.github/workflows/deploy-workspace-production.yml",
      "$TURBO_ROOT$/.github/workflows/workspace-backend-preview.yml",
      "$TURBO_ROOT$/.github/workflows/workspace-gcp-sandbox-smoke.yml",
    ])
  );
  for (const shard of [1, 2] as const) {
    const task = tasks[`test:shard-${shard}`];
    expect(task.dependsOn).toEqual(["test:inputs"]);
    expect(task.env).toEqual(root.tasks.test.env);
  }
});
