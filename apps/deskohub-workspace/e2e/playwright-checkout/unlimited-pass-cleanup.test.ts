import { expect, test } from "bun:test";
import { runCommand } from "../../scripts/shared/command";
import { workspaceDir } from "../runtime";
import { unlimitedPassCleanupCommand } from "./unlimited-pass-cleanup-command";

test("starts under the server-only launcher and refuses to run without its environment", async () => {
  const result = await runCommand(unlimitedPassCleanupCommand, {
    cwd: workspaceDir,
    env: { PATH: process.env.PATH, NODE_ENV: "test" },
    timeoutMs: 15_000,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("Unlimited pass cleanup could not start\n");
}, 20_000);
