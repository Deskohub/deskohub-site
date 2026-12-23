import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnRealClock } from "../real-clock.test-utils";
import type { ReleaseRecord } from "./release-record";

const program = new URL("./interrupted-release.test-utils.ts", import.meta.url)
  .pathname;

/** How long GitHub leaves a cancelled step after its first signal. */
const runnerGraceMillis = 10_000;

runOnRealClock();

let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-interrupted-release-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Start the promotion as the workflow step does, signal the step's shell
 * once the stack run hangs, and report what the run left behind.
 */
const interrupt = async (
  hangs: "plan" | "deploy",
  manner: "obedient" | "stubborn" = "obedient"
) => {
  const step = Bun.spawn(
    [
      "bash",
      "-c",
      `set -euo pipefail
exec "$0" "$@"`,
      process.execPath,
      program,
      directory,
      hangs,
      manner,
    ],
    { stdout: "ignore", stderr: "ignore" }
  );
  try {
    const stackPid = () => {
      try {
        return readFileSync(join(directory, "stack.pid"), "utf8");
      } catch {
        return "";
      }
    };
    while (stackPid() === "") {
      if (step.exitCode !== null) throw new Error("the step ended early");
      await Bun.sleep(20);
    }
    const signalledAt = performance.now();
    step.kill("SIGINT");
    await step.exited;
    const record: ReleaseRecord = await Bun.file(
      join(directory, "record.json")
    ).json();
    return {
      lock: record.writer,
      endedAfterMillis: performance.now() - signalledAt,
      stackRunning: isRunning(Number(stackPid())),
    };
  } finally {
    step.kill("SIGKILL");
  }
};

describe("a cancelled or timed out release step", () => {
  test("frees the lock when it was still planning", async () => {
    const { lock, stackRunning } = await interrupt("plan");
    expect(lock).toBeNull();
    expect(stackRunning).toBe(false);
  }, 15_000);

  test("stops the deploy, then marks the lock in doubt", async () => {
    const { lock, stackRunning } = await interrupt("deploy");
    expect(stackRunning).toBe(false);
    expect(lock).toMatchObject({ operation: "promote", state: "in-doubt" });
  }, 15_000);

  test("does so before GitHub kills it, even when the deploy ignores its signal", async () => {
    const { lock, stackRunning, endedAfterMillis } = await interrupt(
      "deploy",
      "stubborn"
    );
    expect(stackRunning).toBe(false);
    expect(lock).toMatchObject({ state: "in-doubt" });
    expect(endedAfterMillis).toBeLessThan(runnerGraceMillis);
  }, 15_000);
});
