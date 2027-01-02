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

  test("refuses the wizard flag with one error line and one --help pointer on stderr", async () => {
    const { exit, output, errorLines } = await runDhw(["--wizard"]);

    expect(exit._tag).toBe("Failure");
    expect(output).toBe("");
    expect(errorLines).toEqual([
      "Unknown option --wizard.",
      "Run 'dhw --help' for usage.",
    ]);
  });

  test("strips values after = on unknown options and keeps did-you-mean hints for our own names", async () => {
    const marker = "SECRET_OPTION_MARKER";
    const unknownWithValue = await runDhw([
      "reservations",
      "list",
      `--bogus=${marker}`,
    ]);
    expect(unknownWithValue.exit._tag).toBe("Failure");
    expect(unknownWithValue.output).toBe("");
    expect(unknownWithValue.errorLines).toEqual([
      "Unknown option --bogus.",
      "Run 'dhw reservations list --help' for usage.",
    ]);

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

    const typoSubcommand = await runDhw(["reservations", "lis"]);
    expect(typoSubcommand.exit._tag).toBe("Failure");
    expect(typoSubcommand.output).toBe("");
    expect(typoSubcommand.errorLines).toEqual([
      "Unknown subcommand. Did you mean list?",
      "Run 'dhw reservations --help' for usage.",
    ]);
  });

  test("never echoes invalid flag values or unexpected positional arguments", async () => {
    const marker = "SECRET_ARG_MARKER";

    const badDate = await runDhw([
      "bookings",
      "list",
      "--date",
      `https://example.invalid/admin/cli/authenticate?code=${marker}`,
    ]);
    expect(badDate.exit._tag).toBe("Failure");
    expect(badDate.output).toBe("");
    expect(badDate.errorLines).toEqual([
      "Invalid value for --date. Expected a calendar date in YYYY-MM-DD format.",
      "Run 'dhw bookings list --help' for usage.",
    ]);

    const extraArg = await runDhw([
      "customer",
      "quote",
      JSON.stringify({ memo: marker }),
    ]);
    expect(extraArg.exit._tag).toBe("Failure");
    expect(extraArg.output).toBe("");
    expect(extraArg.errorLines).toEqual([
      "Unexpected argument.",
      "Run 'dhw customer quote --help' for usage.",
    ]);

    const emptyDate = await runDhw(["orders", "list", "--from", ""]);
    expect(emptyDate.exit._tag).toBe("Failure");
    expect(emptyDate.output).toBe("");
    expect(emptyDate.errorLines).toEqual([
      "Missing or invalid value for --from. Expected a calendar date in YYYY-MM-DD format.",
      "Run 'dhw orders list --help' for usage.",
    ]);

    const badLogLevel = await runDhw(["overview", "--log-level", marker]);
    expect(badLogLevel.exit._tag).toBe("Failure");
    expect(badLogLevel.output).toBe("");
    expect(badLogLevel.errorLines).toHaveLength(2);
    expect(badLogLevel.errorLines[0]).toContain("--log-level");
    expect(badLogLevel.errorLines[0]).not.toContain(marker);
    expect(badLogLevel.errorLines[1]).toBe(
      "Run 'dhw overview --help' for usage."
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
    expect(errorLines).toEqual([
      "Invalid value for --page. Expected at most 1 value.",
      "Run 'dhw reservations list --help' for usage.",
    ]);
  });
});
