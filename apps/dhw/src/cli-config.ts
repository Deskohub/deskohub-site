import { Console, Effect, Layer } from "effect";
import { CliConfig, type CliError, CliOutput, GlobalFlag } from "effect/cli";
import { sanitizeTerminalLine } from "./terminal-text";

const baseFormatter = CliOutput.defaultFormatter();

const formatOneLine = (error: CliError.CliError) =>
  sanitizeTerminalLine(error.message);

const formatErrorsOneLine = (errors: ReadonlyArray<CliError.CliError>) =>
  errors
    .map(formatOneLine)
    .filter((line) => line.length > 0)
    .join("; ");

const formatter: CliOutput.Formatter = {
  ...baseFormatter,
  formatHelpDoc: ({ inheritedFlags = [], ...doc }) =>
    baseFormatter.formatHelpDoc({
      ...doc,
      flags: [...inheritedFlags, ...doc.flags],
    }),
  formatCliError: formatOneLine,
  formatError: formatOneLine,
  formatErrors: formatErrorsOneLine,
};

/**
 * Keeps requested help, implicit group help, and version output on stdout, and
 * writes invalid-invocation errors to stderr as one error line plus a `--help`
 * pointer so stdout stays empty on every failure.
 */
const presenter: CliOutput.Presenter = {
  present: Effect.fnUntraced(function* (event) {
    const activeFormatter = yield* CliOutput.Formatter;
    switch (event._tag) {
      case "Help":
        return yield* Console.log(activeFormatter.formatHelpDoc(event.helpDoc));
      case "InvalidInvocation": {
        const summary = activeFormatter.formatErrors(event.errors);
        if (summary.length > 0) yield* Console.error(summary);
        const command =
          event.commandPath.length > 0 ? event.commandPath.join(" ") : "dhw";
        return yield* Console.error(`Run '${command} --help' for usage.`);
      }
      case "Version":
        return yield* Console.log(
          activeFormatter.formatVersion(event.name, event.version)
        );
    }
  }),
};

/**
 * How `dhw` presents its commands: the global flags offer no interactive
 * wizard mode, a subcommand's help lists the flags it inherits (such as
 * `--json`) first among its own flags, and invalid invocations print one error
 * line plus a `--help` pointer on stderr.
 */
export const CliConfigLive = Layer.mergeAll(
  CliConfig.layer({
    builtIns: [
      GlobalFlag.Help,
      GlobalFlag.Version,
      GlobalFlag.Completions,
      GlobalFlag.LogLevel,
    ],
  }),
  CliOutput.layer(formatter),
  CliOutput.layerPresenter(presenter)
);
