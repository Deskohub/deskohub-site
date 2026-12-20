import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import {
  isLockedStackAction,
  lockedStackActions,
  lockedStackInvocation,
} from "../scripts/sandbox-locked-stack-actions";
import { sandboxConfig } from "./config/stack-config.test-utils";
import { alchemyStackCommand } from "./release/alchemy-service-apply";

// Allow for a cold CLI process alongside the preview integration suites.
setDefaultTimeout(15_000);

/**
 * Every Alchemy command line this package runs, parsed by the installed
 * Alchemy CLI itself. The entrypoint is a stub that exits with a sentinel
 * code as soon as Alchemy imports it, so a command line the CLI accepts
 * reaches the import and nothing touches a cloud or a state store; one it
 * rejects (an unknown flag, a positional the command has no slot for)
 * exits 1 with its usage first.
 */

const accepted = 97;

const alchemyCommandLines = (): ReadonlyArray<{
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}> => {
  const locked = Object.keys(lockedStackActions)
    .filter(isLockedStackAction)
    .flatMap((action) =>
      lockedStackActions[action].program === "alchemy"
        ? [{ name: action, ...lockedStackInvocation(action, "sandbox") }]
        : []
    );
  const writer = Redacted.make("contract-writer-token");
  const release = (["deploy", "plan"] as const).flatMap((action) => {
    const command = alchemyStackCommand(sandboxConfig, {
      action,
      generation: null,
      writer,
    });
    return command._tag === "StandardCommand"
      ? [
          {
            name: `release ${action}`,
            command: command.command,
            args: command.args.map((arg) =>
              Redacted.isRedacted(arg) ? Redacted.value(arg) : arg
            ),
          },
        ]
      : [];
  });
  return [...locked, ...release];
};

const runAlchemy = (command: string, args: ReadonlyArray<string>) => {
  const cwd = mkdtempSync(join(tmpdir(), "alchemy-cli-contract-"));
  try {
    writeFileSync(join(cwd, "alchemy.run.ts"), `process.exit(${accepted});\n`);
    const result = Bun.spawnSync([command, ...args], {
      cwd,
      env: {
        HOME: cwd,
        PATH: process.env.PATH ?? "",
        CI: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

describe("the installed Alchemy CLI", () => {
  const lines = alchemyCommandLines();
  test("covers every command used by the release and the sandbox proof", () => {
    expect(lines.map(({ name }) => name).sort()).toEqual([
      "destroy",
      "drift",
      "release deploy",
      "release plan",
      "repair",
    ]);
  });

  for (const { name, command, args } of lines) {
    test(`accepts the ${name} command line`, () => {
      const { exitCode, output } = runAlchemy(command, args);
      expect({
        exitCode,
        output: exitCode === accepted ? "" : output,
      }).toEqual({ exitCode: accepted, output: "" });
    });
  }

  test("rejects the entrypoint as a positional argument to drift", () => {
    const { command } = lockedStackInvocation("drift", "sandbox");
    const { exitCode, output } = runAlchemy(command, [
      "drift",
      "alchemy.run.ts",
      "--stage",
      "sandbox",
      "--no-input",
    ]);
    expect(exitCode).toBe(1);
    expect(output).toContain(
      'Unexpected positional argument: "alchemy.run.ts"'
    );
  });
});
