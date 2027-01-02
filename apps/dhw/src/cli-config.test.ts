import { describe, expect, test } from "bun:test";
import { Console, Effect, Exit, Layer, Option } from "effect";
import { Command } from "effect/cli";
import { CliConfigLive } from "./cli-config";
import { dhwCommand } from "./command";
import { DhwConfig } from "./config/dhw-config.service";
import { PlatformLive } from "./platform";
import {
  UnreachedAccessCodeAttemptStore,
  UnreachedAuthenticationService,
  UnreachedClientIdentity,
  UnreachedUpdateService,
  UnreachedWorkspaceAdminApiClient,
} from "./testing/unreached-command-services";

const runDhw = async (args: ReadonlyArray<string>) => {
  const output: string[] = [];
  const errors: string[] = [];
  const layer = Layer.mergeAll(
    UnreachedAccessCodeAttemptStore,
    UnreachedAuthenticationService,
    UnreachedClientIdentity,
    UnreachedUpdateService,
    UnreachedWorkspaceAdminApiClient,
    CliConfigLive,
    Layer.succeed(Console.Console, {
      ...globalThis.console,
      log: (...parts: ReadonlyArray<unknown>) => {
        output.push(parts.join(" "));
      },
      error: (...parts: ReadonlyArray<unknown>) => {
        errors.push(parts.join(" "));
      },
    } satisfies Console.Console)
  ).pipe(
    Layer.provideMerge(
      Layer.succeed(DhwConfig, {
        baseUrl: new URL("https://workspace.example.test"),
        requestHeaders: {},
        isCi: true,
        stateDirectory: "/tmp/dhw-cli-config-test",
        updateChecksDisabled: true,
      })
    ),
    Layer.provideMerge(PlatformLive)
  );
  const exit = await Command.runWith(dhwCommand, { version: "1.3.0" })(
    args
  ).pipe(Effect.provide(layer), Effect.exit, Effect.runPromise);
  return {
    exit,
    output: output.join("\n"),
    errors: errors.join("\n"),
    errorLines: errors,
  };
};

/** The flag names listed under a help section, such as `GLOBAL FLAGS`. */
const sectionFlags = (help: string, section: string) => {
  const lines = help.split("\n");
  const start = lines.indexOf(section);
  const end = lines.findIndex(
    (line, index) => index > start && /^[A-Z]/.test(line)
  );
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .filter((line) => line.trim() !== "")
    .map((line) => line.trim().split(/\s{2,}|\s</)[0]);
};

describe("dhw global flags", () => {
  test("offers help, version, completions and log level, without wizard mode", async () => {
    const { output } = await runDhw(["--help"]);

    expect(sectionFlags(output, "GLOBAL FLAGS")).toEqual([
      "--help, -h",
      "--version, -v",
      "--completions",
      "--log-level",
    ]);
  });

  test("lists the inherited --json flag first among a subcommand's flags", async () => {
    const { output } = await runDhw(["reservations", "list", "--help"]);

    expect(output.split("\n")).not.toContain("INHERITED FLAGS");
    expect(sectionFlags(output, "FLAGS")[0]).toBe("--json");
  });

  test("prints one sanitized error line (with did-you-mean hints) and one --help pointer on stderr", async () => {
    const wizard = await runDhw(["--wizard"]);
    expect(wizard.exit._tag).toBe("Failure");
    expect(wizard.output).toBe("");
    expect(wizard.errorLines).toHaveLength(2);
    expect(wizard.errorLines[0]).toContain("--wizard");
    expect(wizard.errorLines[0]).not.toContain("\n");
    expect(wizard.errorLines[1]).toBe("Run 'dhw --help' for usage.");

    const typoFlag = await runDhw([
      "reservations",
      "list",
      "--dat",
      "2027-01-02",
    ]);
    expect(typoFlag.exit._tag).toBe("Failure");
    expect(typoFlag.output).toBe("");
    expect(typoFlag.errorLines).toHaveLength(2);
    expect(typoFlag.errorLines[0]).toContain("--dat");
    expect(typoFlag.errorLines[0]).toContain("Did you mean");
    expect(typoFlag.errorLines[0]).toContain("--date");
    expect(typoFlag.errorLines[1]).toBe(
      "Run 'dhw reservations list --help' for usage."
    );

    const controlDate = await runDhw([
      "bookings",
      "list",
      "--date",
      "bad\u001b[2K\rdate",
    ]);
    expect(controlDate.exit._tag).toBe("Failure");
    expect(controlDate.output).toBe("");
    expect(controlDate.errorLines).toHaveLength(2);
    expect(controlDate.errorLines[0]).toContain("YYYY-MM-DD");
    expect(controlDate.errorLines[0]).not.toContain("\u001b");
    expect(controlDate.errorLines[1]).toBe(
      "Run 'dhw bookings list --help' for usage."
    );
  });

  test("keeps requested --help and implicit group help on stdout with empty stderr", async () => {
    const requested = await runDhw(["--help"]);
    expect(Exit.isSuccess(requested.exit)).toBe(true);
    expect(requested.output).toContain("USAGE");
    expect(requested.errors).toBe("");

    const rootNoArgs = await runDhw([]);
    expect(rootNoArgs.exit._tag).toBe("Failure");
    expect(rootNoArgs.output).toContain("USAGE");
    expect(rootNoArgs.errors).toBe("");

    const groupNoSubcommand = await runDhw(["reservations"]);
    expect(groupNoSubcommand.exit._tag).toBe("Failure");
    expect(groupNoSubcommand.output).toContain("USAGE");
    expect(groupNoSubcommand.errors).toBe("");
  });

  test("writes the same PowerShell completion script for powershell and pwsh", async () => {
    const powershell = await runDhw(["--completions", "powershell"]);
    const pwsh = await runDhw(["--completions", "pwsh"]);

    expect(Exit.isSuccess(powershell.exit)).toBe(true);
    expect(powershell.output).not.toBe("");
    expect(pwsh.output).toBe(powershell.output);
  });

  test("refuses a single-value flag given twice before running the command", async () => {
    const { exit, output, errorLines } = await runDhw([
      "reservations",
      "list",
      "--page",
      "1",
      "--page",
      "2",
    ]);

    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    expect(error).toMatchObject({
      _tag: "ShowHelp",
      commandPath: ["dhw", "reservations", "list"],
      errors: [{ _tag: "InvalidValue", option: "page", kind: "flag" }],
    });
    expect(output).toBe("");
    expect(errorLines).toHaveLength(2);
    expect(errorLines[0]).toContain("--page");
    expect(errorLines[1]).toBe("Run 'dhw reservations list --help' for usage.");
  });
});
