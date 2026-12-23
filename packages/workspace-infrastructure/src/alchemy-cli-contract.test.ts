import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { sandboxConfig } from "./config/stack-config.test-utils";
import { alchemyStackCommand } from "./release/alchemy-service-apply";

// Allow for a cold CLI process alongside the preview integration suites.
setDefaultTimeout(30_000);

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
  const writer = Redacted.make("contract-writer-token");
  const runs = (["deploy", "plan"] as const).flatMap((action) =>
    ([undefined, "foundation", "candidate"] as const).map((scope) => ({
      action,
      scope,
    }))
  );
  return runs.flatMap(({ action, scope }) => {
    const command = alchemyStackCommand(sandboxConfig, {
      action,
      scope,
      generation: null,
      writer,
    });
    return command._tag === "StandardCommand"
      ? [
          {
            name: ["release", action, scope].filter(Boolean).join(" "),
            command: command.command,
            args: command.args.map((arg) =>
              Redacted.isRedacted(arg) ? Redacted.value(arg) : arg
            ),
          },
        ]
      : [];
  });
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
  test("covers every command the release runs", () => {
    expect(lines.map(({ name }) => name).sort()).toEqual([
      "release deploy",
      "release deploy candidate",
      "release deploy foundation",
      "release plan",
      "release plan candidate",
      "release plan foundation",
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

  /**
   * Runs `alchemy <action>` on a throwaway local stack of one resource that
   * notes each provider call. The state store is a folder in `cwd`.
   */
  const runProbeStack = (action: "deploy" | "plan", readFails = false) => {
    const cwd = mkdtempSync(join(tmpdir(), "alchemy-plan-contract-"));
    const calls = join(cwd, "calls.log");
    try {
      writeFileSync(calls, "");
      symlinkSync(
        join(import.meta.dir, "..", "node_modules"),
        join(cwd, "node_modules")
      );
      writeFileSync(
        join(cwd, "alchemy.run.ts"),
        `import { appendFileSync } from "node:fs";
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { localState } from "alchemy/State/LocalState";
import * as Effect from "effect/Effect";
const Probe = Resource("Contract.Probe");
const note = (call) =>
  Effect.sync(() => appendFileSync(${JSON.stringify(calls)}, call + "\\n"));
export default Alchemy.Stack(
  "Contract",
  {
    providers: Provider.succeed(Probe, {
      list: () => Effect.succeed([]),
      read: () =>
        note("read").pipe(
          Effect.andThen(
            ${readFails} ? Effect.die(new Error("permission denied")) : Effect.succeed(undefined)
          )
        ),
      reconcile: ({ news }) => note("reconcile").pipe(Effect.as(news)),
      delete: () => note("delete"),
    }),
    state: localState(),
  },
  Effect.gen(function* () {
    yield* Probe("One", { name: "one" });
    return {};
  })
);
`
      );
      const { status } = spawnSync(
        lines[0]?.command ?? "",
        [
          action,
          "alchemy.run.ts",
          "--stage",
          "probe",
          ...(action === "deploy" ? ["--yes"] : []),
          "--no-input",
        ],
        {
          cwd,
          env: { HOME: cwd, PATH: process.env.PATH ?? "", CI: "1" },
          stdio: "ignore",
        }
      );
      return {
        succeeded: status === 0,
        calls: readFileSync(calls, "utf8").trim().split("\n"),
        wroteState: existsSync(join(cwd, ".alchemy", "state")),
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  // The release treats a failed plan as proof that nothing was applied.
  test("a plan changes no resource and no state", () => {
    expect(runProbeStack("plan")).toEqual({
      succeeded: true,
      calls: ["read"],
      wroteState: false,
    });
  });

  test("a failed plan changes no resource and no state", () => {
    expect(runProbeStack("plan", true)).toEqual({
      succeeded: false,
      calls: ["read"],
      wroteState: false,
    });
  });

  // Without this, a probe that never notices a change would pass as well.
  test("a deploy of the same stack changes both", () => {
    expect(runProbeStack("deploy")).toEqual({
      succeeded: true,
      calls: ["read", "reconcile"],
      wroteState: true,
    });
  });
});
