import { describe, expect, test } from "bun:test";
import { Effect, Logger, References } from "effect";
import { runStandaloneWorkspaceEffect } from "./standalone-workspace-effect";
import { setStandaloneWorkspaceObservability } from "./standalone-workspace-observability";

describe("runStandaloneWorkspaceEffect", () => {
  test("resolves with the effect's value and annotates its logs", async () => {
    const annotations: unknown[] = [];
    setStandaloneWorkspaceObservability(
      Logger.layer([
        Logger.make(({ fiber }) => {
          annotations.push(fiber.getRef(References.CurrentLogAnnotations));
        }),
      ])
    );

    try {
      const value = await runStandaloneWorkspaceEffect("test.standalone")(
        Effect.logInfo("ran").pipe(Effect.as(42))
      );
      expect(value).toBe(42);
    } finally {
      Reflect.deleteProperty(
        globalThis,
        Symbol.for("@deskohub-workspace/standalone-observability")
      );
    }

    expect(annotations).toEqual([
      { boundary: "run", operation: "test.standalone" },
    ]);
  });

  test("rejects with the failure", async () => {
    const failure = new Error("expected failure");

    await expect(
      runStandaloneWorkspaceEffect("test.failure")(Effect.fail(failure))
    ).rejects.toBe(failure);
  });

  test("rejects with a defect", async () => {
    const defect = new Error("expected defect");

    await expect(
      runStandaloneWorkspaceEffect("test.defect")(Effect.die(defect))
    ).rejects.toBe(defect);
  });
});
